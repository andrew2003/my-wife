import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createApiProxy, type ApiProxyOptions } from "../lib/api-proxy";
import nextConfig from "../next.config.mjs";

const KIB = 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

type Seen = { req: IncomingMessage; bytes: number; done: boolean; body: string };

/** The proxy behind a server that hands it the request as Next does: with a streamed body. */
async function setup(
  options: Partial<ApiProxyOptions> = {},
  respond?: Parameters<typeof createServer>[1],
) {
  const seen: Seen[] = [];
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const gateway = createServer(
    respond ??
      ((req, res) => {
        const entry = { req, bytes: 0, done: false, body: "" };
        seen.push(entry);
        req.on("data", (chunk: Buffer) => {
          entry.bytes += chunk.length;
          // Only the small bodies are compared.
          if (entry.bytes < KIB) entry.body += chunk;
        });
        req.on("end", async () => {
          entry.done = true;
          if (req.url!.includes("hold")) await gate;
          res.writeHead(201, {
            "content-type": "application/json",
            "set-cookie": ["a=1; Path=/", "b=2; Path=/"],
          });
          res.end(JSON.stringify({ bytes: entry.bytes }));
        });
      }),
  );
  cleanups.push(() => open());
  const gatewayUrl = `http://127.0.0.1:${await listen(gateway)}`;
  const proxy = createApiProxy({ gatewayUrl, ...options });
  const web = createServer(async (req, res) => {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const response = await proxy(
      new Request(`http://web.test${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        duplex: "half",
      } as RequestInit),
    );
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) res.setHeader("set-cookie", cookies);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const port = await listen(web);

  function start(
    path: string,
    given: Record<string, string | number> = {},
    method = "POST",
    session = true,
  ) {
    const headers = session ? { cookie: "mw_session=s", ...given } : given;
    let client!: ClientRequest;
    const response = new Promise<{ res: IncomingMessage; body: string }>((resolve, reject) => {
      client = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ res, body }));
      });
      client.on("error", reject);
    });
    response.catch(() => {});
    cleanups.push(() => client.destroy());
    return { client, response };
  }
  return { seen, start, open: () => open() };
}

const until = async (done: () => boolean) => {
  while (!done()) await sleep(5);
};

describe("the /api proxy for requests with a body", () => {
  it("passes the request and the response through", async () => {
    const { seen, start } = await setup();
    const sent = start("/api/faults/a%20b/answer?x=1&y=%2F", {
      cookie: "mw_session=s",
      "content-type": "application/json",
    });
    sent.client.end('{"a":1}');
    const { res, body } = await sent.response;
    expect(res.statusCode).toBe(201);
    expect(res.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(JSON.parse(body)).toEqual({ bytes: 7 });
    expect(seen[0]?.req.url).toBe("/api/faults/a%20b/answer?x=1&y=%2F");
    expect(seen[0]?.req.method).toBe("POST");
    expect(seen[0]?.req.headers.cookie).toBe("mw_session=s");
    expect(seen[0]?.req.headers["x-forwarded-host"]).toMatch(/^127\.0\.0\.1:/);
  });

  it("sends the body on while it is still arriving", async () => {
    const { seen, start } = await setup();
    const sent = start("/api/x", { "content-length": 200 * KIB });
    sent.client.write(Buffer.alloc(100 * KIB));
    await until(() => (seen[0]?.bytes ?? 0) === 100 * KIB);
    expect(seen[0]?.done).toBe(false);
    sent.client.end(Buffer.alloc(100 * KIB));
    expect((await sent.response).res.statusCode).toBe(201);
  });

  it("answers 413 to a declared size over the limit without calling the gateway", async () => {
    const { seen, start } = await setup({ maxBodyBytes: 100 * KIB });
    const sent = start("/api/x", { "content-length": 100 * KIB + 1 });
    sent.client.write("a");
    expect((await sent.response).res.statusCode).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it("answers 413 when a body of no declared size grows over the limit", async () => {
    const { start } = await setup({ maxBodyBytes: 100 * KIB });
    const sent = start("/api/x");
    sent.client.write(Buffer.alloc(60 * KIB));
    sent.client.write(Buffer.alloc(60 * KIB));
    expect((await sent.response).res.statusCode).toBe(413);
  });

  it("refuses a large upload over the number in flight, but not a small request", async () => {
    const { seen, start, open } = await setup({ maxUploads: 1 });
    const body = Buffer.alloc(100 * KIB);
    const first = start("/api/hold", { "content-length": body.length });
    first.client.end(body);
    await until(() => seen[0]?.done === true);

    const second = start("/api/x", { "content-length": body.length });
    second.client.end(body);
    const refused = await second.response;
    expect(refused.res.statusCode).toBe(503);
    expect(JSON.parse(refused.body)).toEqual({ ok: false, error: { code: "gateway.busy" } });
    expect(refused.res.headers["retry-after"]).toBeDefined();

    const small = start("/api/x", { "content-length": 2 });
    small.client.end("{}");
    expect((await small.response).res.statusCode).toBe(201);

    open();
    expect((await first.response).res.statusCode).toBe(201);
    await sleep(20);
    const third = start("/api/x", { "content-length": body.length });
    third.client.end(body);
    expect((await third.response).res.statusCode).toBe(201);
  });

  it("answers 408 to a large body that does not finish in time and frees its place", async () => {
    const { start } = await setup({ maxUploads: 1, bodyTimeoutMs: 150 });
    const stalled = start("/api/x", { "content-length": 100 * KIB });
    stalled.client.write("a");
    expect((await stalled.response).res.statusCode).toBe(408);
    const next = start("/api/x", { "content-length": 100 * KIB });
    next.client.end(Buffer.alloc(100 * KIB));
    expect((await next.response).res.statusCode).toBe(201);
  });

  it("passes on an answer the gateway gives before the body is complete", async () => {
    const { start } = await setup({ maxUploads: 1 }, (_req, res) => {
      res.writeHead(401, { connection: "close" });
      res.end("no");
    });
    for (let i = 0; i < 2; i++) {
      const sent = start("/api/x", { "content-length": 100 * KIB });
      sent.client.write("a");
      expect((await sent.response).res.statusCode).toBe(401);
    }
  });

  it("answers 502 when the gateway cannot be reached", async () => {
    const { start } = await setup({ gatewayUrl: "http://127.0.0.1:1" });
    const sent = start("/api/x");
    sent.client.end("{}");
    expect((await sent.response).res.statusCode).toBe(502);
  });
});

describe("the framing of a forwarded request", () => {
  const smuggled = "GET /api/smuggled HTTP/1.1\r\nHost: x\r\n\r\n";
  const received = (seen: Seen[]) => seen.map((s) => [s.req.method, s.req.url, s.body]);

  it.each(["DELETE", "OPTIONS", "POST"])(
    "keeps a chunked %s body inside its own request",
    async (method) => {
      const { seen, start } = await setup();
      const sent = start("/api/x", { "transfer-encoding": "chunked" }, method);
      sent.client.end(smuggled);
      expect((await sent.response).res.statusCode).toBe(201);
      const next = start("/api/next", { "content-length": 2 });
      next.client.end("{}");
      expect(JSON.parse((await next.response).body)).toEqual({ bytes: 2 });
      expect(received(seen)).toEqual([
        [method, "/api/x", smuggled],
        ["POST", "/api/next", "{}"],
      ]);
    },
  );

  it.each(["GET", "HEAD"])(
    "declares no body on a %s whose body it does not pass on",
    async (method) => {
      const { seen, start } = await setup();
      const sent = start("/api/x", { "content-length": smuggled.length }, method);
      sent.client.end(smuggled);
      expect((await sent.response).res.statusCode).toBe(201);
      const next = start("/api/next", { "content-length": 2 });
      next.client.end("{}");
      expect((await next.response).res.statusCode).toBe(201);
      expect(received(seen)).toEqual([
        [method, "/api/x", ""],
        ["POST", "/api/next", "{}"],
      ]);
      expect(seen[0]?.req.headers["content-length"]).toBeUndefined();
    },
  );

  it("drops the headers the client names in Connection", async () => {
    const { seen, start } = await setup();
    const sent = start("/api/x", {
      connection: "close, X-Private, content-length",
      "x-private": "1",
      "x-kept": "2",
      "content-length": 2,
    });
    sent.client.end("{}");
    expect((await sent.response).res.statusCode).toBe(201);
    expect(seen[0]?.req.headers["x-private"]).toBeUndefined();
    expect(seen[0]?.req.headers["x-kept"]).toBe("2");
    expect(seen[0]?.body).toBe("{}");
  });
});

describe("large bodies without a credential", () => {
  const length = 100 * KIB;

  it("are refused before the gateway is called", async () => {
    const { seen, start } = await setup();
    const declarations: Record<string, number>[] = [{ "content-length": length }, {}];
    for (const headers of declarations) {
      const sent = start("/api/x", headers, "POST", false);
      sent.client.write("a");
      expect((await sent.response).res.statusCode).toBe(401);
    }
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["/api/ingest/webhook/inbound-email", "x-ingest-secret"],
    ["/api/notify/webhooks/telegram/s", "x-telegram-bot-api-secret-token"],
    ["/api/notify/webhooks/discord/s", "x-signature-ed25519"],
  ])("pass on %s with its webhook header", async (path, name) => {
    const { start } = await setup();
    const sent = start(path, { "content-length": length, [name]: "s" }, "POST", false);
    sent.client.end(Buffer.alloc(length));
    expect((await sent.response).res.statusCode).toBe(201);
  });

  it("are not needed for a small body", async () => {
    const { start } = await setup();
    const sent = start("/api/x", { "content-length": 2 }, "POST", false);
    sent.client.end("{}");
    expect((await sent.response).res.statusCode).toBe(201);
  });
});

describe("the /api routing", () => {
  it("lets Next proxy only requests without a body", async () => {
    const rules = await nextConfig.rewrites!();
    expect(rules).toEqual([
      expect.objectContaining({
        source: "/api/:path*",
        missing: [
          { type: "header", key: "content-length" },
          { type: "header", key: "transfer-encoding" },
        ],
      }),
    ]);
  });

  it("serves every method of a request with a body from the streaming proxy", async () => {
    const route = await import("../app/api/[...path]/route");
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
      expect(typeof route[method]).toBe("function");
    }
  });
});
