import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { resolveGatewayUrl } from "./gateway-url.mjs";

export type ApiProxyOptions = {
  /** Default: `GATEWAY_URL`, read per request. */
  gatewayUrl: string;
  /** Largest body passed on; above the gateway's own upload limit, so that the gateway refuses. */
  maxBodyBytes: number;
  /** Large uploads passed on at one time (`WEB_PROXY_MAX_UPLOADS`). */
  maxUploads: number;
  /** Time a large body has to arrive (`WEB_PROXY_BODY_TIMEOUT_MS`); above the gateway's. */
  bodyTimeoutMs: number;
};

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_UPLOADS = 32;
const BODY_TIMEOUT_MS = 150_000;
/** A body up to this size is not counted: it costs little and is what most actions send. */
const SMALL_BODY_BYTES = 64 * 1024;
/** Silence on the gateway connection after which the request is given up, as in Next's proxy. */
const GATEWAY_IDLE_TIMEOUT_MS = 30_000;

/** Headers of one connection, which are not passed on. */
const HOP_BY_HOP = new Set([
  "connection",
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** A positive whole number from the environment, else the default. */
function fromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function refusal(status: number, code: string, headers: Record<string, string> = {}): Response {
  return Response.json({ ok: false, error: { code } }, { status, headers });
}

function responseHeaders(res: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(res.headersDistinct)) {
    if (HOP_BY_HOP.has(name)) continue;
    for (const value of values ?? []) headers.append(name, value);
  }
  return headers;
}

/**
 * A proxy to the gateway that streams the request body, holding only what is on its way. It does
 * not check the session: the gateway does, and its early answer is passed back at once.
 */
export function createApiProxy(options: Partial<ApiProxyOptions> = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const maxUploads = options.maxUploads ?? fromEnv("WEB_PROXY_MAX_UPLOADS", MAX_UPLOADS);
  const bodyTimeoutMs =
    options.bodyTimeoutMs ?? fromEnv("WEB_PROXY_BODY_TIMEOUT_MS", BODY_TIMEOUT_MS);
  let uploads = 0;

  return function proxy(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const gateway = new URL(options.gatewayUrl ?? resolveGatewayUrl(process.env));
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name)) headers[name] = value;
    });
    headers["x-forwarded-host"] = request.headers.get("host") ?? url.host;
    headers.host = gateway.host;

    const length = request.headers.get("content-length");
    const declared = length === null ? undefined : Number(length);
    if (declared !== undefined && declared > maxBodyBytes) {
      return Promise.resolve(refusal(413, "gateway.body_too_large"));
    }
    const large = request.body !== null && (declared ?? Infinity) > SMALL_BODY_BYTES;
    if (large && uploads >= maxUploads) {
      return Promise.resolve(refusal(503, "gateway.busy", { "retry-after": "5" }));
    }
    if (large) uploads += 1;
    let counted = large;
    const release = () => {
      if (counted) uploads -= 1;
      counted = false;
    };

    return new Promise<Response>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const send = gateway.protocol === "https:" ? httpsRequest : httpRequest;
      const upstream: ClientRequest = send(
        new URL(`${url.pathname}${url.search}`, gateway),
        { method: request.method, headers, signal: request.signal },
        (res) => {
          res.once("close", release);
          const status = res.statusCode ?? 502;
          const empty = request.method === "HEAD" || [204, 205, 304].includes(status);
          if (empty) res.resume();
          resolve(
            new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), {
              status,
              headers: responseHeaders(res),
            }),
          );
        },
      );
      /** Answers here and drops the gateway request; the rest of the body is read and dropped. */
      const giveUp = (response: Response) => {
        resolve(response);
        upstream.destroy();
      };
      upstream.setTimeout(GATEWAY_IDLE_TIMEOUT_MS, () =>
        giveUp(refusal(502, "gateway.upstream_unavailable")),
      );
      upstream.on("error", () => resolve(refusal(502, "gateway.upstream_unavailable")));

      if (!request.body) {
        upstream.once("close", release);
        upstream.end();
        return;
      }
      // Not `pipeline`: it would destroy the client's request when the gateway answers early,
      // and that answer would be lost.
      const body = Readable.fromWeb(request.body as NodeReadableStream);
      let received = 0;
      if (large) {
        timer = setTimeout(
          () => giveUp(refusal(408, "gateway.upload_timeout", { connection: "close" })),
          bodyTimeoutMs,
        );
      }
      upstream.once("close", () => {
        clearTimeout(timer);
        release();
        body.resume();
      });
      upstream.on("drain", () => body.resume());
      body.on("data", (chunk: Buffer) => {
        if (upstream.destroyed) return;
        received += chunk.length;
        if (received > maxBodyBytes) return giveUp(refusal(413, "gateway.body_too_large"));
        if (!upstream.write(chunk)) body.pause();
      });
      body.on("end", () => {
        clearTimeout(timer);
        if (!upstream.destroyed) upstream.end();
      });
      body.on("error", () => upstream.destroy());
    });
  };
}
