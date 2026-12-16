import type { AppConfig } from "@my-wife/config";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import {
  GoogleAuthService,
  InMemoryLinkStore,
  SyncAuthError,
  type GoogleOAuthClient,
  type LinkStore,
  type SyncTarget,
} from "./auth/google-auth";
import type { CalendarCoordinator } from "./calendar/calendar-coordinator";
import type { SheetExportService } from "./sheets/sheet-export";
import { startCalendarTimer } from "./calendar/calendar-timer";
import en from "./locales/en.json";
import vi from "./locales/vi.json";

export const SERVICE_NAME = "sync";

const CATALOGS: Record<"en" | "vi", Record<string, string>> = { en, vi };

export type SyncAuthDeps = {
  google: GoogleOAuthClient;
  store?: LinkStore;
  /** Reads the user's `google_sync` consent (from identity). */
  hasConsent(userId: string): Promise<boolean>;
  now?: () => Date;
};

export type SyncServiceDeps = ServiceDeps & {
  syncAuth?: SyncAuthDeps;
  exporter?: SheetExportService;
  calendar?: {
    coordinator: CalendarCoordinator;
    now?: () => Date;
    /** Starts the automatic sync when the app is ready and stops it on close. */
    auto?: { users(): Promise<string[]>; tickMs: number };
  };
};

const isTarget = (v: unknown): v is SyncTarget => v === "sheets" || v === "calendar";

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: SyncServiceDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });

  const msg = (code: string) =>
    CATALOGS[config.uiLanguage][`sync.error.${code}`] ?? CATALOGS.en[`sync.error.${code}`] ?? code;

  if (deps.syncAuth) {
    const a = deps.syncAuth;
    const now = a.now ?? (() => new Date());
    const auth = new GoogleAuthService({
      google: a.google,
      store: a.store ?? new InMemoryLinkStore(),
      encryptionKey: config.sessionSecret,
      hasConsent: a.hasConsent,
    });
    // The gateway sets x-user-id. Responses never carry token material.
    const userOf = (h: unknown) => (typeof h === "string" && h ? h : "local");
    const fail = (code: string) => ({ ok: false as const, error: { code, message: msg(code) } });

    app.post("/sync/link/start", async (req, reply) => {
      const target = (req.body as { target?: unknown } | null)?.target;
      if (!isTarget(target)) return reply.code(400).send(fail("bad_request"));
      try {
        const { authorizationUrl } = await auth.start(
          userOf(req.headers["x-user-id"]),
          target,
          now(),
        );
        return { ok: true, data: { authorizationUrl } };
      } catch (e) {
        if (e instanceof SyncAuthError)
          return reply.code(e.code === "consent_required" ? 403 : 400).send(fail(e.code));
        throw e;
      }
    });

    app.post("/sync/link/callback", async (req, reply) => {
      const b = (req.body ?? {}) as { target?: unknown; code?: unknown; state?: unknown };
      if (!isTarget(b.target) || typeof b.code !== "string" || typeof b.state !== "string") {
        return reply.code(400).send(fail("bad_request"));
      }
      try {
        const link = await auth.complete(
          userOf(req.headers["x-user-id"]),
          b.target,
          b.code,
          b.state,
          now(),
        );
        return { ok: true, data: { target: link.target, state: link.state } };
      } catch (e) {
        if (e instanceof SyncAuthError)
          return reply.code(e.code === "consent_required" ? 403 : 400).send(fail(e.code));
        throw e;
      }
    });

    app.get("/sync/status", async (req) => ({
      ok: true,
      data: await auth.status(userOf(req.headers["x-user-id"])),
    }));

    // Internal entry for the `consent.revoked` event.
    app.post("/events/consent-revoked", async (req) => {
      const b = (req.body ?? {}) as { userId?: unknown };
      if (typeof b.userId === "string") await auth.revokeConsent(b.userId);
      return { ok: true, data: {} };
    });
  }

  if (deps.exporter) {
    const exporter = deps.exporter;
    // On-demand one-way export; the result is never read back (spec 41 section 2).
    app.post("/sync/export", async (req, reply) => {
      const user = req.headers["x-user-id"];
      if (typeof user !== "string" || user === "") {
        return reply
          .code(401)
          .send({ ok: false, error: { code: "unauthorized", message: msg("unauthorized") } });
      }
      const kind = (req.body as { kind?: unknown } | null)?.kind;
      if (kind !== "timetable" && kind !== "history") {
        return reply
          .code(400)
          .send({ ok: false, error: { code: "bad_request", message: msg("bad_request") } });
      }
      const r = await exporter.export(user, kind);
      if (!r.ok) {
        return reply
          .code(409)
          .send({ ok: false, error: { code: r.reason, message: msg(r.reason) } });
      }
      return { ok: true, data: { spreadsheetRef: r.spreadsheetRef } };
    });
  }

  if (deps.calendar) {
    const { coordinator } = deps.calendar;
    const now = deps.calendar.now ?? (() => new Date());
    const calendarUser = (h: unknown) => (typeof h === "string" && h ? h : null);
    const unauthorized = () => ({
      ok: false as const,
      error: { code: "unauthorized", message: msg("unauthorized") },
    });
    if (deps.calendar.auto) {
      const auto = deps.calendar.auto;
      let stop: (() => void) | undefined;
      app.addHook("onReady", async () => {
        stop = startCalendarTimer({ coordinator, now, ...auto });
      });
      app.addHook("onClose", async () => stop?.());
    }

    // "Sync now": one provider or every chosen one; ignores the automatic interval.
    app.post("/sync/calendar/now", async (req, reply) => {
      const p = (req.body as { provider?: unknown } | null)?.provider;
      if (p !== undefined && p !== "google" && p !== "apple") {
        return reply
          .code(400)
          .send({ ok: false, error: { code: "bad_request", message: msg("bad_request") } });
      }
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      try {
        const results = await coordinator.syncNow(user, p, now());
        return { ok: true, data: { results } };
      } catch (e) {
        if (e instanceof Error && e.message === "provider_not_chosen") {
          return reply
            .code(409)
            .send({ ok: false, error: { code: e.message, message: msg(e.message) } });
        }
        throw e;
      }
    });

    app.get("/sync/calendar/status", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      return { ok: true, data: await coordinator.connectionStatus(user) };
    });

    app.get("/sync/calendar/reconciliation", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      return { ok: true, data: coordinator.reconciliation(user) ?? null };
    });

    app.get("/sync/calendar/action-items", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      return { ok: true, data: { items: coordinator.actionItems(user) } };
    });
  }
  return app;
}
