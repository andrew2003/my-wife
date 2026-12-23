import type { AppConfig } from "@my-wife/config";
import {
  AppleConnectRequestSchema,
  CalendarProviderSchema,
  StartLinkRequestSchema,
  SyncCalendarNowRequestSchema,
  SheetExportKindSchema,
  SheetExportRequestSchema,
  SheetPeriodExportRequestSchema,
  type CalendarProvider,
  type CalendarSetupReturnReason,
  type ConsentKind,
} from "@my-wife/contracts";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import type { Writable } from "node:stream";
import {
  AppleConnectError,
  connectAppleCalendar,
  type AppleSetupDeps,
} from "./apple/apple-connect";
import {
  CALENDAR_SCREEN_STATE,
  GoogleAuthService,
  InMemoryLinkStore,
  SyncAuthError,
  type GoogleOAuthClient,
  type LinkStore,
  type SyncTarget,
} from "./auth/google-auth";
import type { ChosenProviderStore } from "./calendar/calendar-choice";
import type { CalendarCoordinator } from "./calendar/calendar-coordinator";
import type { SheetExportService } from "./sheets/sheet-export";
import { startCalendarTimer } from "./calendar/calendar-timer";
import en from "./locales/en.json";
import vi from "./locales/vi.json";

export const SERVICE_NAME = "sync";

const CATALOGS: Record<"en" | "vi", Record<string, string>> = { en, vi };

/** Locale lookup for sheet titles, tab names and cells. */
export const sheetLabels =
  (language: "en" | "vi") =>
  (key: string): string =>
    CATALOGS[language][key] ?? CATALOGS.en[key] ?? key;

export type SyncAuthDeps = {
  google: GoogleOAuthClient;
  store?: LinkStore;
  /** Reads the user's `google_sync` consent (from identity). */
  hasConsent(userId: string): Promise<boolean>;
  now?: () => Date;
  /** Public address of the web app, where the Google return path redirects (default: relative). */
  webUrl?: string;
};

export type SyncServiceDeps = ServiceDeps & {
  syncAuth?: SyncAuthDeps;
  /** Where a calendar connected in setup is recorded as chosen (`sync.calendar_providers`). */
  chosenProviders?: ChosenProviderStore;
  appleSetup?: AppleSetupDeps;
  /** Log destination; tests capture it to prove secrets never reach logs. */
  logStream?: Writable;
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
    logStream: deps.logStream,
  });

  /** Per-provider cleanups run by the `consent.revoked` entry below. */
  const revokers: Partial<Record<ConsentKind, (userId: string) => Promise<void>>> = {};

  /** Per-provider credential removals of the disconnect route. */
  const disconnectors: Partial<Record<CalendarProvider, (userId: string) => Promise<void>>> = {};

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
      onConnected: async (userId, target) => {
        if (target !== "calendar") return;
        await deps.calendar?.coordinator.connectedNow(userId, "google");
        await deps.chosenProviders?.add(userId, "google");
      },
    });
    // The gateway sets x-user-id. Responses never carry token material.
    const userOf = (h: unknown) => (typeof h === "string" && h ? h : "local");
    const fail = (code: string) => ({ ok: false as const, error: { code, message: msg(code) } });
    // Google consent revoked: tokens dropped, no more writes, and Google leaves the choice.
    revokers.google_sync = async (userId) => {
      await auth.revokeConsent(userId);
      await deps.chosenProviders?.remove(userId, "google");
    };

    disconnectors.google = (userId) => auth.disconnect(userId, "calendar");

    app.post("/sync/link/start", async (req, reply) => {
      const body = StartLinkRequestSchema.safeParse(req.body);
      if (!body.success || !isTarget(body.data.target)) {
        return reply.code(400).send(fail("bad_request"));
      }
      const { target, returnTo } = body.data;
      try {
        const { authorizationUrl } = await auth.start(
          userOf(req.headers["x-user-id"]),
          target,
          now(),
          returnTo,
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

    // Where Google sends the browser after sign-in from setup. The destination is fixed by
    // configuration, so nothing in the request can turn this into an open redirect. The query
    // holds the code and state, so the request is not logged.
    const webBase = (a.webUrl ?? "").replace(/\/+$/, "");
    app.get("/sync/link/google/callback", { logLevel: "silent" }, async (req, reply) => {
      const q = req.query as { code?: unknown; state?: unknown; error?: unknown };
      const user = req.headers["x-user-id"];
      // One of two fixed pages; the state only says which.
      const fromScreen = typeof q.state === "string" && q.state.startsWith(CALENDAR_SCREEN_STATE);
      const back = (reason?: CalendarSetupReturnReason) => {
        const query = new URLSearchParams({
          ...(fromScreen ? {} : { step: "3" }),
          calendar: "google",
          result: reason ? "failed" : "connected",
          ...(reason ? { reason } : {}),
        }).toString();
        const page = fromScreen ? "/schedule/calendar" : "/onboarding";
        return reply.redirect(`${webBase}${page}?${query}`, 302);
      };
      if (typeof user !== "string" || !user || typeof q.state !== "string") {
        return back("invalid_state");
      }
      try {
        if (typeof q.code !== "string" || q.error !== undefined) {
          const pending = await auth.abort(user, "calendar", q.state);
          return back(pending ? "access_denied" : "invalid_state");
        }
        await auth.complete(user, "calendar", q.code, q.state, now());
        return back();
      } catch (e) {
        return back(e instanceof SyncAuthError ? e.code : "link_failed");
      }
    });
  }

  if (deps.appleSetup) {
    const setup = deps.appleSetup;
    const statusOf = {
      consent_required: 403,
      invalid_credentials: 422,
      apple_unavailable: 502,
      test_event_failed: 502,
    } as const;
    disconnectors.apple = (userId) => setup.credentials.delete(userId);
    const text = sheetLabels(config.uiLanguage);
    const fail = (code: string) => ({ ok: false as const, error: { code, message: msg(code) } });
    // Apple consent revoked: the stored credentials go and Apple leaves the choice.
    revokers.apple_calendar_sync = async (userId) => {
      await setup.credentials.delete(userId);
      await deps.chosenProviders?.remove(userId, "apple");
    };

    app.post("/sync/link/apple", async (req, reply) => {
      const user = req.headers["x-user-id"];
      if (typeof user !== "string" || !user) return reply.code(401).send(fail("unauthorized"));
      const body = AppleConnectRequestSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(fail("bad_request"));
      try {
        await connectAppleCalendar(
          {
            ...setup,
            onConnected: async (u) => {
              await deps.calendar?.coordinator.connectedNow(u, "apple");
              await deps.chosenProviders?.add(u, "apple");
            },
          },
          user,
          body.data,
          {
            calendarName: text("sync.calendar.name"),
            testEventTitle: text("sync.calendar.test_event_title"),
          },
        );
        return { ok: true, data: { connected: true } };
      } catch (e) {
        if (e instanceof AppleConnectError) {
          return reply.code(statusOf[e.code]).send(fail(e.code));
        }
        throw e;
      }
    });
  }

  if (deps.exporter) {
    const exporter = deps.exporter;
    const error = (code: string) => ({
      ok: false as const,
      error: { code, message: msg(code) },
    });
    const statusOf = {
      not_linked: 409,
      source_unavailable: 502,
      export_failed: 502,
      period_not_found: 404,
    } as const;

    // On-demand one-way export; the result is never read back (spec 41 section 2).
    app.post("/sync/export", async (req, reply) => {
      const user = req.headers["x-user-id"];
      if (typeof user !== "string" || user === "") {
        return reply.code(401).send(error("unauthorized"));
      }
      const body = SheetExportRequestSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(error("bad_request"));
      const r = await exporter.export(user, body.data.kind);
      if (!r.ok) return reply.code(statusOf[r.reason]).send(error(r.reason));
      return { ok: true, data: { export: r.export } };
    });

    // One closed cycle or week, or every listed period of a mode (ADR 0097).
    app.post("/sync/export/periods", async (req, reply) => {
      const user = req.headers["x-user-id"];
      if (typeof user !== "string" || user === "") {
        return reply.code(401).send(error("unauthorized"));
      }
      const body = SheetPeriodExportRequestSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(error("bad_request"));
      const r = await exporter.exportPeriods(user, body.data);
      if (!r.ok) return reply.code(statusOf[r.reason]).send(error(r.reason));
      return { ok: true, data: { periods: r.periods } };
    });

    app.get("/sync/export/periods", async (req, reply) => {
      const user = req.headers["x-user-id"];
      if (typeof user !== "string" || user === "") {
        return reply.code(401).send(error("unauthorized"));
      }
      return { ok: true, data: { periods: await exporter.exportedPeriods(user) } };
    });

    app.get("/sync/export", async (req, reply) => {
      const user = req.headers["x-user-id"];
      if (typeof user !== "string" || user === "") {
        return reply.code(401).send(error("unauthorized"));
      }
      const kind = SheetExportKindSchema.safeParse((req.query as { kind?: unknown }).kind);
      if (!kind.success) return reply.code(400).send(error("bad_request"));
      return { ok: true, data: { export: await exporter.last(user, kind.data) } };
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
        stop = startCalendarTimer({
          coordinator,
          now,
          ...auto,
          onError: () => app.log.error("calendar timer failed"),
        });
      });
      app.addHook("onClose", async () => stop?.());
    }

    const failure = (code: string) => ({
      ok: false as const,
      error: { code, message: msg(code) },
    });

    /** A code-like message, else the error's class: never provider text in a log. */
    const logFailure = (e: unknown) => {
      const known = e instanceof Error && /^[a-z][a-z0-9_]{0,60}$/.test(e.message);
      const code = known ? e.message : e instanceof Error ? e.name : "unknown";
      app.log.error({ code }, "calendar sync failed");
    };

    // "Sync now" for one provider, or every chosen one; ignores the automatic interval.
    app.post("/sync/calendar/now", async (req, reply) => {
      const body = SyncCalendarNowRequestSchema.safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send(failure("bad_request"));
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      try {
        const results = await coordinator.syncNow(user, body.data.provider, now());
        // A failed provider does not fail the request, so it is logged here; `error` is a code.
        for (const { provider, ok, error } of results) {
          if (!ok) app.log.error({ provider, code: error }, "calendar sync failed");
        }
        // The provider's own error text stays inside the service.
        return {
          ok: true,
          data: { results: results.map(({ provider, ok, at }) => ({ provider, ok, at })) },
        };
      } catch (e) {
        if (e instanceof Error && e.message === "provider_not_chosen") {
          return reply.code(409).send(failure(e.message));
        }
        logFailure(e);
        return reply.code(502).send(failure("sync_failed"));
      }
    });

    app.get("/sync/calendar/status", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      return {
        ok: true,
        data: {
          ...(await coordinator.connectionStatus(user)),
          nextAutoSyncAt: await coordinator.nextAutoSyncAt(user),
        },
      };
    });

    app.get("/sync/calendar/reconciliation", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      return { ok: true, data: await coordinator.view(user) };
    });

    // Compare only: reads the calendars and writes nothing.
    app.post("/sync/calendar/compare", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      try {
        const found = await coordinator.compare(user, now());
        return { ok: true, data: found ? await coordinator.view(user) : null };
      } catch (e) {
        logFailure(e);
        return reply.code(502).send(failure("sync_failed"));
      }
    });

    // Removes only the calendar credentials of one provider; the Sheets link stays.
    app.delete("/sync/calendar/connections/:provider", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      const provider = CalendarProviderSchema.safeParse(
        (req.params as { provider?: unknown }).provider,
      );
      if (!provider.success) return reply.code(400).send(failure("bad_request"));
      const remove = disconnectors[provider.data];
      if (!remove) return reply.code(503).send(failure("provider_unavailable"));
      // Out of the choice first, so a sync running meanwhile raises nothing for it.
      await deps.chosenProviders?.disconnect(user, provider.data);
      await remove(user);
      await coordinator.forget(user, provider.data);
      return { ok: true, data: { disconnected: true } };
    });

    app.get("/sync/calendar/action-items", async (req, reply) => {
      const user = calendarUser(req.headers["x-user-id"]);
      if (!user) return reply.code(401).send(unauthorized());
      return { ok: true, data: { items: await coordinator.openActionItems(user) } };
    });
  }

  // Internal entry for the `consent.revoked` event: it removes only the link and the stored
  // credentials of the provider whose consent was revoked. A body without `kind` means the
  // Google consent, as before.
  app.post("/events/consent-revoked", async (req) => {
    const b = (req.body ?? {}) as { userId?: unknown; kind?: unknown };
    if (typeof b.userId === "string") {
      const kind = b.kind === undefined ? "google_sync" : b.kind;
      await revokers[kind as ConsentKind]?.(b.userId);
    }
    return { ok: true, data: {} };
  });
  return app;
}
