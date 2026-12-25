import type { FastifyReply, FastifyRequest } from "fastify";
import type { Writable } from "node:stream";
import type { AppConfig } from "@my-wife/config";
import { servicePort } from "@my-wife/config";
import { SETTINGS } from "@my-wife/contracts";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";

export const SERVICE_NAME = "gateway";
export const SESSION_COOKIE = "mw_session";
export const USER_ID_HEADER = "x-user-id";
export const USER_ROLE_HEADER = "x-user-role";
/** Present only when identity verified a session fresh enough for admin actions. */
export const SESSION_FRESH_HEADER = "x-session-fresh";

export type GatewayOptions = {
  /** Log destination; tests capture it to prove sign-in secrets never reach logs. */
  logStream?: Writable;
  fetch?: typeof fetch;
  /** Time limits for receiving an evidence upload; default from the environment, see below. */
  uploadTimeouts?: { idleMs: number; totalMs: number };
  upstreams?: {
    identity: string;
    budget: string;
    schedule: string;
    rules: string;
    ai?: string;
    notify?: string;
    ingest?: string;
    monitor?: string;
    sync?: string;
  };
};

/** Routes reachable without a session. Everything else under /api needs one. */
const PUBLIC_ROUTES = new Set<string>(["GET /api/auth/google", "GET /api/auth/google/callback"]);

/** The headers that authenticate a bot webhook (Discord, Telegram); no others are forwarded. */
const WEBHOOK_HEADERS = [
  "x-signature-ed25519",
  "x-signature-timestamp",
  "x-telegram-bot-api-secret-token",
] as const;
const WEBHOOK_SECRET = /^[A-Za-z0-9_-]+$/;

/** The mail worker's webhook; ingest authenticates it by the shared secret header. */
const INBOUND_EMAIL_PATH = "/webhook/inbound-email";
const INGEST_SECRET_HEADER = "x-ingest-secret";
/** A mail of `ingest.max_email_bytes` as base64 plus its JSON envelope, as ingest accepts it. */
const INBOUND_BODY_LIMIT = Math.ceil((SETTINGS["ingest.max_email_bytes"].default * 4) / 3) + 4096;

/**
 * The one route that carries files (base64 in JSON). The limit of one file is the user setting
 * `evidence.max_file_mb` (at most 10 MB, ADR 0163), which `rules` enforces; one answer holds
 * several files, so the gateway only mirrors the transport guard of that route in `rules`: it
 * takes 4 files of 10 MB as base64 (#1821).
 */
const EVIDENCE_PATH = "/api/faults/:id/answer";
const EVIDENCE_BODY_LIMIT = 54 * 1024 * 1024;
/**
 * Upload bodies held in memory at one time, over all users: one of the largest, or several of
 * the usual size. More than this does not fit the container (256 MB).
 */
const EVIDENCE_IN_FLIGHT_BUDGET = EVIDENCE_BODY_LIMIT;
const busy = { ok: false, error: { code: "gateway.busy" } } as const;
/**
 * A body must keep arriving (`UPLOAD_IDLE_TIMEOUT_MS`) and be complete in time
 * (`UPLOAD_BODY_TIMEOUT_MS`), or a stalled client would keep its share of the budget.
 */
const UPLOAD_IDLE_TIMEOUT_MS = 20_000;
const UPLOAD_BODY_TIMEOUT_MS = 120_000;
const uploadTimedOut = { ok: false, error: { code: "gateway.upload_timeout" } } as const;

/** How much of a received body is handed to `fetch` at a time. */
const FORWARD_PIECE_BYTES = 64 * 1024;

/**
 * A received body as `fetch` options that send it in views of the one buffer. A string or a
 * buffer given as the body would be copied whole, which does not fit the container (#1821).
 */
function forwardedBody(body: Buffer) {
  let at = 0;
  return {
    duplex: "half",
    body: new ReadableStream<Uint8Array>({
      pull(out) {
        if (at >= body.length) return out.close();
        out.enqueue(body.subarray(at, (at += FORWARD_PIECE_BYTES)));
      },
    }),
  };
}

/** A positive number of milliseconds from the environment, else the default. */
function millisFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Public routes answer with a redirect and cookies; these headers pass through untouched. */
const PASSTHROUGH_HEADERS = ["location", "set-cookie", "cache-control"] as const;

/** Paths owned by the schedule service (daily checklist and task actions). */
const SCHEDULE_PREFIXES = [
  "/checklist",
  "/tasks",
  "/sessions",
  "/wake",
  "/weeks",
  "/templates",
  "/recurrences",
  "/timetable-sheet",
  "/timetable-rows",
  "/routines",
  "/days-off",
  "/sleep",
  "/special-modes",
  "/subtasks",
];
/** Paths owned by the sync service (Google link and status). */
const SYNC_PREFIXES = ["/sync"];
/** Google's return path of the calendar link: it needs the session and answers a redirect. */
const SYNC_RETURN_PATH = "/sync/link/google/callback";
/** Admin API (spec 50): owned by identity, needs role admin. */
const ADMIN_PREFIXES = ["/admin"];
const BUDGET_PREFIXES = ["/budget"];
/**
 * Routes only services call. The wake photo ones are here because the send time and the image of
 * the proof must come from the chat channel: from a browser a user could forge both.
 */
const INTERNAL_PREFIXES = [
  "/internal",
  "/notify/internal",
  "/ai/wake",
  "/wake/photos",
  "/wake/up",
  // Habit days feed the tapering review; the web app does not record them.
  "/routines/habit-days",
  // The bot's side of the inbox thread, written by ai and the chat adapters (ADR 0117).
  "/notify/thread",
  // Read by rules and notify only.
  "/ai/evidence",
  "/ai/commands/definitions",
];
/**
 * Scheduled jobs and event intake of any service, with or without the service prefix: a caller
 * could run a job or forge an event. Only the first segment after the service is matched, so a
 * user's own name (a custom command called "jobs") is not.
 */
const INTERNAL_SEGMENTS =
  /^(?:\/(?:ai|budget|ingest|monitor|notify|sync))?\/(?:jobs|events)(?:\/|$)/;
/** The raw bank email, read by ai to learn a template. */
const RAW_EMAIL_ROUTE = /^\/ingest\/receipts\/[^/]+\/raw-email$/;
/**
 * Opening and closing monitor's focus session, which follows schedule's events. From a browser it
 * would stop the heartbeat_lost faults of a running session, or suppress late_start.
 */
const MONITOR_SESSION_ROUTES = /^\/monitor\/sessions\/(?:start|[^/]+\/end)$/;
/** Paths a browser may only read; other methods are for services. */
const READ_ONLY_ROUTES = new Set<string>(["/notify/action-items"]);
/**
 * Routes whose body never passes the gateway: it may carry the time of the event, which only the
 * server may choose from a browser.
 */
const BODYLESS_ROUTES = new Set<string>(["/sleep/activity"]);
/** Paths owned by the rules service (contracts, penalties, faults and appeals). */
const RULES_PREFIXES = ["/contracts", "/penalties", "/faults", "/appeals", "/rewards"];

/**
 * Prefixes owned by ai, notify, ingest and monitor. Entries in the first list keep their
 * path; the service prefix itself (for example /notify/inbox) is stripped before forwarding.
 */
const AI_PREFIXES = ["/keys", "/models", "/chat"];
const NOTIFY_PREFIXES = ["/push"];
const STRIPPED_PREFIXES = ["/ai", "/notify", "/ingest", "/monitor"] as const;
type StrippedService = "ai" | "notify" | "ingest" | "monitor";

/**
 * Query parameters by which a service takes the time of a request (`GET /routines?at=`), for time
 * simulation over internal calls. A browser never chooses the server time, so they are dropped.
 */
const TIME_PARAMS = new Set<string>(["at"]);

/** The query string to forward, with its `?`: as sent, less the time parameters. */
function forwardedQuery(query: string | undefined): string {
  // Read the query as `fetch` will send it, which may differ from the raw request line.
  const sent = new URL(`http://gateway/?${query ?? ""}`).search.slice(1);
  const kept = sent.split("&").filter((pair) => {
    const [name] = new URLSearchParams(pair).keys();
    return name !== undefined && !TIME_PARAMS.has(name);
  });
  return kept.length > 0 ? `?${kept.join("&")}` : "";
}

function isUnder(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`));
}

/** True for a route only schedulers and services may call, on the services' own ports. */
function isInternal(method: string, key: string): boolean {
  return (
    isUnder(key, INTERNAL_PREFIXES) ||
    INTERNAL_SEGMENTS.test(key) ||
    RAW_EMAIL_ROUTE.test(key) ||
    MONITOR_SESSION_ROUTES.test(key) ||
    (method !== "GET" && READ_ONLY_ROUTES.has(key))
  );
}

/**
 * Decode, lowercase and collapse a request path for authorisation and routing.
 * Returns undefined for malformed escapes, dot segments or an encoded slash/backslash,
 * which the caller rejects with 400.
 */
function normalizePath(rawPath: string): { key: string; clean: string } | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\\") || (decoded !== rawPath && /%2f/i.test(rawPath))) return undefined;
  const segments = decoded.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === "." || s === ".." || s.includes("%"))) return undefined;
  return {
    key: `/${segments.join("/").toLowerCase()}`,
    clean: `/${segments.map(encodeURIComponent).join("/")}`,
  };
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

/** Binds the Google sign-in state to the browser (ADR 0044); identity needs it on the callback. */
const OAUTH_COOKIE = "mw_oauth";

/** The one `name=value` pair of a Cookie header, as sent; nothing else from the header. */
function cookiePair(header: string | undefined, name: string): string | undefined {
  return (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
}

const CLEARED_SESSION_COOKIE = `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
const notFound = { ok: false, error: { code: "gateway.not_found" } } as const;
const unauthorized = { ok: false, error: { code: "gateway.unauthorized" } } as const;
const forbidden = { ok: false, error: { code: "gateway.forbidden" } } as const;
const freshRequired = { ok: false, error: { code: "gateway.fresh_session_required" } } as const;
const badRequest = { ok: false, error: { code: "gateway.bad_path" } } as const;
const unavailable = { ok: false, error: { code: "gateway.upstream_unavailable" } } as const;

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: ServiceDeps = {}, options: GatewayOptions = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
    logStream: options.logStream,
  });
  const doFetch = options.fetch ?? fetch;
  const url = (envName: string, service: Parameters<typeof servicePort>[0]) =>
    process.env[envName] ?? `http://localhost:${servicePort(service)}`;
  const given = options.upstreams;
  const upstreams = {
    identity: given?.identity ?? url("IDENTITY_URL", "identity"),
    budget: given?.budget ?? url("BUDGET_URL", "budget"),
    schedule: given?.schedule ?? url("SCHEDULE_URL", "schedule"),
    rules: given?.rules ?? url("RULES_URL", "rules"),
    ai: given?.ai ?? url("AI_URL", "ai"),
    notify: given?.notify ?? url("NOTIFY_URL", "notify"),
    ingest: given?.ingest ?? url("INGEST_URL", "ingest"),
    monitor: given?.monitor ?? url("MONITOR_URL", "monitor"),
    sync: given?.sync ?? url("SYNC_URL", "sync"),
  };

  type Session = { data: { user: { id: string; role?: string }; fresh?: boolean } };

  /** The session behind a token, as identity verifies it; undefined when it is not valid. */
  async function verifySession(token: string): Promise<Session | undefined> {
    const res = await doFetch(`${upstreams.identity}/sessions/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    return res.ok ? ((await res.json()) as Session) : undefined;
  }

  async function forward(
    base: string,
    path: string,
    method: string,
    body: unknown,
    userId?: string,
    role?: string,
    cookie?: string,
    fresh?: boolean,
  ) {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (userId) headers[USER_ID_HEADER] = userId;
    // Set from the verified session only; a client-supplied value is never forwarded.
    if (role) headers[USER_ROLE_HEADER] = role;
    if (fresh) headers[SESSION_FRESH_HEADER] = "true";
    let payload: string | undefined;
    if (body !== undefined && method !== "GET" && method !== "HEAD") {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    return doFetch(`${base}${path}`, { method, headers, body: payload, redirect: "manual" });
  }

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const [rawPath = "", query] = req.url.split("?");
    const path = rawPath.replace(/^\/api/, "") || "/";
    const normalized = normalizePath(path);
    if (normalized === undefined) return reply.code(400).send(badRequest);
    // Service-to-service routes are never reachable through the gateway.
    if (isInternal(req.method, normalized.key)) return reply.code(404).send(notFound);
    const suffix = forwardedQuery(query);
    const send = async (res: Response) => {
      const text = await res.text();
      reply.code(res.status);
      const type = res.headers.get("content-type");
      if (type) reply.header("content-type", type);
      const location = normalized.key === SYNC_RETURN_PATH && res.headers.get("location");
      if (location) reply.header("location", location);
      return reply.send(text);
    };

    try {
      if (PUBLIC_ROUTES.has(`${req.method} /api${normalized.clean}`)) {
        const res = await forward(
          upstreams.identity,
          normalized.clean + suffix,
          req.method,
          req.body,
          undefined,
          undefined,
          // Only the sign-in binding: never the session or any other cookie.
          cookiePair(req.headers.cookie, OAUTH_COOKIE),
        );
        for (const name of PASSTHROUGH_HEADERS) {
          const values = name === "set-cookie" ? res.headers.getSetCookie() : [];
          const one = res.headers.get(name);
          if (values.length > 0) reply.header(name, values);
          else if (one) reply.header(name, one);
        }
        return await send(res);
      }

      const token = readCookie(req.headers.cookie, SESSION_COOKIE);

      // Sign-out is idempotent: no session still answers 204 and clears the cookie.
      if (req.method === "POST" && normalized.key === "/auth/sign-out") {
        if (token) {
          const res = await forward(upstreams.identity, "/auth/sign-out", "POST", { token });
          if (!res.ok) return reply.code(502).send(unavailable);
        }
        return reply.header("set-cookie", CLEARED_SESSION_COOKIE).code(204).send();
      }

      if (!token) return reply.code(401).send(unauthorized);
      const session = await verifySession(token);
      if (!session) return reply.code(401).send(unauthorized);

      if (isUnder(normalized.key, ADMIN_PREFIXES) && session.data.user.role !== "admin") {
        return reply.code(403).send(forbidden);
      }

      // Admin screens need a recent sign-in; a missing answer counts as stale (fail closed).
      if (isUnder(normalized.key, ADMIN_PREFIXES) && session.data.fresh !== true) {
        return reply.code(401).send(freshRequired);
      }

      if (normalized.key === "/me") return reply.code(200).send(session);

      const owner = STRIPPED_PREFIXES.find((p) => isUnder(normalized.key, [p]));
      if (owner) {
        const rest = normalized.clean.slice(owner.length) || "/";
        return await send(
          await forward(
            upstreams[owner.slice(1) as StrippedService],
            rest + suffix,
            req.method,
            req.body,
            session.data.user.id,
          ),
        );
      }

      const base = isUnder(normalized.key, AI_PREFIXES)
        ? upstreams.ai
        : isUnder(normalized.key, NOTIFY_PREFIXES)
          ? upstreams.notify
          : isUnder(normalized.key, SYNC_PREFIXES)
            ? upstreams.sync
            : isUnder(normalized.key, BUDGET_PREFIXES)
              ? upstreams.budget
              : isUnder(normalized.key, SCHEDULE_PREFIXES)
                ? upstreams.schedule
                : isUnder(normalized.key, RULES_PREFIXES)
                  ? upstreams.rules
                  : upstreams.identity;
      return await send(
        await forward(
          base,
          normalized.clean + suffix,
          req.method,
          BODYLESS_ROUTES.has(normalized.key) ? undefined : req.body,
          session.data.user.id,
          session.data.user.role,
          undefined,
          session.data.fresh === true,
        ),
      );
    } catch (err) {
      req.log.error({ err: (err as Error).message }, "upstream request failed");
      return reply.code(502).send(unavailable);
    }
  };

  // Senders without a session: the mail worker (ingest checks its secret) and the chat bots.
  // Telegram and Discord call notify without a session; notify authenticates each request by the
  // secret path segment or the signature. The body is forwarded as sent, because Discord signs it.
  void app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) =>
      done(null, body),
    );
    scope.post(
      "/api/notify/webhooks/:channel(^(?:telegram|discord)$)/:secret",
      // The secret is part of the URL, so requests are not logged.
      { logLevel: "silent" },
      async (req, reply) => {
        const { channel, secret } = req.params as { channel: string; secret: string };
        if (!WEBHOOK_SECRET.test(secret)) return reply.code(400).send(badRequest);
        const headers: Record<string, string> = { "content-type": "application/json" };
        for (const name of WEBHOOK_HEADERS) {
          const value = req.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        try {
          const res = await doFetch(`${upstreams.notify}/webhooks/${channel}/${secret}`, {
            method: "POST",
            headers,
            body: typeof req.body === "string" ? req.body : "",
            redirect: "manual",
          });
          reply.code(res.status);
          const type = res.headers.get("content-type");
          if (type) reply.header("content-type", type);
          return reply.send(await res.text());
        } catch {
          return reply.code(502).send(unavailable);
        }
      },
    );
    scope.post(
      `/api/ingest${INBOUND_EMAIL_PATH}`,
      {
        bodyLimit: INBOUND_BODY_LIMIT,
        // Refused before the body is read; ingest is what checks the value.
        onRequest: async (req, reply) => {
          if (!req.headers[INGEST_SECRET_HEADER]) return reply.code(401).send(unauthorized);
        },
      },
      async (req, reply) => {
        try {
          const res = await doFetch(`${upstreams.ingest}${INBOUND_EMAIL_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [INGEST_SECRET_HEADER]: String(req.headers[INGEST_SECRET_HEADER]),
            },
            body: typeof req.body === "string" ? req.body : "",
            redirect: "manual",
          });
          reply.code(res.status);
          const type = res.headers.get("content-type");
          if (type) reply.header("content-type", type);
          return reply.send(await res.text());
        } catch {
          return reply.code(502).send(unavailable);
        }
      },
    );
  });

  // Evidence upload: the session is checked before the body is read, so only a signed-in user gets
  // the larger limit, and the body is forwarded as sent instead of being parsed and rebuilt here.
  const uploadTimeouts = options.uploadTimeouts ?? {
    idleMs: millisFromEnv("UPLOAD_IDLE_TIMEOUT_MS", UPLOAD_IDLE_TIMEOUT_MS),
    totalMs: millisFromEnv("UPLOAD_BODY_TIMEOUT_MS", UPLOAD_BODY_TIMEOUT_MS),
  };
  void app.register(async (scope) => {
    type Upload = {
      session: Session;
      /** True once the whole body is in memory; only the handler frees the share then. */
      received: boolean;
      release: () => void;
      stopTimers: () => void;
      idle?: NodeJS.Timeout;
      total?: NodeJS.Timeout;
    };
    const uploads = new WeakMap<FastifyRequest, Upload>();
    let inFlightBytes = 0;
    /** Reserves the declared size; undefined when it does not fit. */
    const reserve = (req: FastifyRequest, session: Session): Upload | undefined => {
      // Without a declared size the body may be as large as the route allows.
      const declared = Number(req.headers["content-length"] ?? EVIDENCE_BODY_LIMIT);
      // Over the route limit nothing is kept: the body is refused with 413.
      let held = declared > EVIDENCE_BODY_LIMIT ? 0 : declared;
      if (inFlightBytes + held > EVIDENCE_IN_FLIGHT_BUDGET) return undefined;
      inFlightBytes += held;
      const upload: Upload = {
        session,
        received: false,
        release: () => {
          inFlightBytes -= held;
          held = 0;
        },
        stopTimers: () => {
          clearTimeout(upload.idle);
          clearTimeout(upload.total);
        },
      };
      return upload;
    };
    /** Ends an upload whose body is late: answers 408, then drops the connection and the bytes. */
    const abandon = (req: FastifyRequest, reply: FastifyReply, upload: Upload) => {
      upload.stopTimers();
      upload.release();
      reply.raw.once("finish", () => req.raw.destroy());
      void reply.header("connection", "close").code(408).send(uploadTimedOut);
    };
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) =>
      done(null, body),
    );
    scope.post(
      EVIDENCE_PATH,
      {
        bodyLimit: EVIDENCE_BODY_LIMIT,
        onRequest: async (req, reply) => {
          try {
            const token = readCookie(req.headers.cookie, SESSION_COOKIE);
            const session = token ? await verifySession(token) : undefined;
            if (!session) return reply.code(401).send(unauthorized);
            // The client left while the session was checked: nothing to read or to keep.
            if (reply.raw.destroyed) return reply.hijack();
            const upload = reserve(req, session);
            if (!upload) return reply.code(503).header("retry-after", "5").send(busy);
            uploads.set(req, upload);
            reply.raw.once("close", () => {
              upload.stopTimers();
              // A received body stays in memory until the handler is done with it.
              if (!upload.received) upload.release();
            });
          } catch (err) {
            req.log.error({ err: (err as Error).message }, "upstream request failed");
            return reply.code(502).send(unavailable);
          }
        },
        // A callback hook, so the parser listens in the same tick as the listener added here.
        preParsing: (req, reply, payload, done) => {
          const upload = uploads.get(req)!;
          const expire = () => abandon(req, reply, upload);
          upload.total = setTimeout(expire, uploadTimeouts.totalMs);
          upload.idle = setTimeout(expire, uploadTimeouts.idleMs);
          payload.on("data", () => upload.idle?.refresh());
          done(null, payload);
        },
        preValidation: async (req) => {
          const upload = uploads.get(req)!;
          upload.stopTimers();
          upload.received = true;
        },
      },
      async (req, reply) => {
        const upload = uploads.get(req)!;
        const [rawPath = "", query] = req.url.split("?");
        const normalized = normalizePath(rawPath.replace(/^\/api/, ""));
        if (normalized === undefined) {
          upload.release();
          return reply.code(400).send(badRequest);
        }
        const { user } = upload.session.data;
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "content-length": String(body.length),
          [USER_ID_HEADER]: user.id,
        };
        if (user.role) headers[USER_ROLE_HEADER] = user.role;
        try {
          const res = await doFetch(
            `${upstreams.rules}${normalized.clean}${forwardedQuery(query)}`,
            {
              ...forwardedBody(body),
              method: "POST",
              headers,
              redirect: "manual",
            },
          );
          reply.code(res.status);
          const type = res.headers.get("content-type");
          if (type) reply.header("content-type", type);
          return reply.send(await res.text());
        } catch (err) {
          req.log.error({ err: (err as Error).message }, "upstream request failed");
          return reply.code(502).send(unavailable);
        } finally {
          upload.release();
        }
      },
    );
  });

  // The sign-in query holds the Google code and state, so these two do not log requests.
  for (const url of ["/api/auth/google", "/api/auth/google/callback"]) {
    app.route({ method: "GET", url, logLevel: "silent", handler });
  }
  // The calendar link's return path carries a code and state too.
  app.route({ method: "GET", url: `/api${SYNC_RETURN_PATH}`, logLevel: "silent", handler });
  app.route({ method: ["GET", "POST", "PUT", "PATCH", "DELETE"], url: "/api/*", handler });
  return app;
}
