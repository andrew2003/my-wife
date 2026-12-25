import type { AppConfig } from "@my-wife/config";
import {
  GiveReasonRequestSchema,
  StartBreakRequestSchema,
  HeartbeatRequestSchema,
  MonitorStartSessionRequestSchema,
  type EventEnvelope,
  SETTINGS,
  parseEvent,
  type SettingKey,
  type SupervisionLevel,
} from "@my-wife/contracts";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import {
  createMemoryBreakStore,
  createMemoryHeartbeatStore,
  createMemoryWaiverStore,
  type Outage,
  type BreakResult,
  endBreak,
  startBreak,
  createMemoryNudgeStore,
  announceSignalEnds,
  endLostSession,
  hearFromLostSession,
  markLostSessions,
  processHardSignals,
  createMemorySessionStore,
  processSoftSignals,
  createMemoryTicketStore,
  createMemoryUrgentStore,
  endMonitoring,
  findOpenTicket,
  giveReason,
  recordHeartbeat,
  runGapCheck,
  runLateStartCheck,
  type MonitoredBlock,
  runUrgentJob,
  startMonitoring,
  type MonitorDeps,
  type MonitorState,
} from "./monitoring";
import { createMemorySignalStore } from "./signals";
import { createMemoryStartStore } from "./session-starts";
import { summarizeSession } from "./session-summary";
import { followScheduleSession } from "./schedule-sessions";
import {
  answerTaper,
  createMemorySupervisionStore,
  reviewWeek,
  trackSpecialMode,
} from "./tapering";

export const SERVICE_NAME = "monitor";

export type MonitorServiceDeps = ServiceDeps & {
  /** Time is a parameter so tests can simulate it. */
  now?: () => Date;
  /** Reads the user's settings (identity `GET /settings` in production). */
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /** Announces events on the bus; a no-op without NATS. */
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** Hands an urgent message to notify; the default throws, so nothing counts as delivered. */
  sendUrgent?: MonitorDeps["sendUrgent"];
  /** Declared incidents and platform outages for a user (admin incidents plus the internal health log). */
  listOutages?: (userId: string) => Promise<readonly Outage[]>;
  /** Asks schedule whether a focus session still runs (`GET /sessions/:id` in production). */
  readFocusSession?: MonitorDeps["readFocusSession"];
  /** Faults of one focus session from rules (`GET /faults?sessionId=`); the summary is unavailable without it. */
  readSessionFaults?: MonitorDeps["readSessionFaults"];
  readSessionOutcome?: MonitorDeps["readSessionOutcome"];
  /** Saves an accepted supervision level in identity; only the record keeps it without one. */
  saveSupervisionLevel?: MonitorDeps["saveSupervisionLevel"];
  /** Storage ports; in memory unless given. Production keeps `signals`, `starts`,
   * `tickets`, `urgent` and `breaks` in PostgreSQL. */
  state?: Partial<MonitorState>;
  /** Monitored blocks that have started, with their day-off and leave facts; none until schedule is wired. */
  listMonitoredBlocks?: (now: Date) => Promise<readonly MonitoredBlock[]>;
  /** Account state and commitment, so onboarding or unsigned accounts get no `late_start`. */
  readAccountStanding?: MonitorDeps["readAccountStanding"];
};

declare module "fastify" {
  interface FastifyInstance {
    /** Opens tickets for sessions whose heartbeat is missing; the caller passes `now`. */
    runGapCheck: (now: Date) => Promise<{ tickets: string[]; failed: string[] }>;
    /** Sends, escalates and expires urgent messages; the caller passes `now`. */
    runUrgentJob: (now: Date) => Promise<{ failed: string[] }>;
    /** Opens a `late_start` ticket for monitored blocks with no session after the grace period. */
    runLateStartCheck: (now: Date) => Promise<{ tickets: string[]; failed: string[] }>;
    monitorState: MonitorState;
    /** Consumer of the `session.*` events: opens, pauses and ends the monitoring session. */
    onScheduleSession: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `week.closed`; the weekly review that may ask `ask.supervision_taper`. */
    onWeekClosed: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `notify.reply_received` and `notify.question_expired` for the taper question. */
    onReplyReceived: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `special_mode.started` and `special_mode.ended`; such weeks are neutral for tapering. */
    onSpecialMode: (event: EventEnvelope) => Promise<void>;
    /** The supervision level and clean streak of a user (the setting's level until reviewed). */
    supervisionOf: (userId: string) => { level: SupervisionLevel; cleanWeeks: number };
    /** Starts a planned pause (pomodoro, meal); internal callers only, no HTTP route. */
    startScheduledBreak: (
      userId: string,
      sessionId: string,
      minutes: number,
    ) => Promise<BreakResult>;
  }
}

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: MonitorServiceDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });
  const state: MonitorState = {
    heartbeats: deps.state?.heartbeats ?? createMemoryHeartbeatStore(),
    waivers: deps.state?.waivers ?? createMemoryWaiverStore(),
    breaks: deps.state?.breaks ?? createMemoryBreakStore(),
    nudges: deps.state?.nudges ?? createMemoryNudgeStore(),
    sessions: deps.state?.sessions ?? createMemorySessionStore(),
    tickets: deps.state?.tickets ?? createMemoryTicketStore(),
    urgent: deps.state?.urgent ?? createMemoryUrgentStore(),
    signals: deps.state?.signals ?? createMemorySignalStore(),
    starts: deps.state?.starts ?? createMemoryStartStore(),
    supervision: deps.state?.supervision ?? createMemorySupervisionStore(),
  };
  const monitor: MonitorDeps = {
    state,
    now: deps.now ?? (() => new Date()),
    bootedAt: (deps.now ?? (() => new Date()))().getTime(),
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings ?? (async () => ({})),
    saveSupervisionLevel: deps.saveSupervisionLevel,
    locale: config.uiLanguage,
    listOutages: deps.listOutages ?? (async () => []),
    readFocusSession: deps.readFocusSession,
    readSessionFaults: deps.readSessionFaults,
    readSessionOutcome: deps.readSessionOutcome,
    listMonitoredBlocks: deps.listMonitoredBlocks ?? (async () => []),
    readAccountStanding: deps.readAccountStanding,
    sendUrgent:
      deps.sendUrgent ??
      (async () => {
        throw new Error("notify is not wired");
      }),
  };

  markLostSessions(monitor);

  const fail = (reply: { code(n: number): unknown }, status: number, code: string) => {
    reply.code(status);
    return { ok: false, error: { code } };
  };
  const userOf = (headers: Record<string, unknown>) => {
    const id = headers["x-user-id"];
    return typeof id === "string" && id ? id : undefined;
  };

  app.post("/sessions/start", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const parsed = MonitorStartSessionRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "monitor.invalid_request");
    const res = await startMonitoring(monitor, userId, parsed.data);
    if (!res.ok) {
      if (res.error === "camera.permission_blocked") {
        reply.code(409);
        return {
          ok: false,
          error: { code: res.error, details: { messageKey: "monitor.camera.blocked_warning" } },
        };
      }
      return fail(reply, 409, res.error);
    }
    // Acknowledged only once the start survives a restart, database or not.
    await state.starts.journaled();
    return { ok: true, data: { sessionId: res.session.id, startedAt: res.session.startedAt } };
  });

  /** Heartbeats carry filtered events only; the schema is strict, so a frame is rejected. */
  app.post("/heartbeat", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const parsed = HeartbeatRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "monitor.invalid_request");
    const res = recordHeartbeat(monitor, userId, parsed.data.sessionId);
    // A first camera signal is a start.
    await state.starts.journaled();
    if (res === "not_found") {
      const ends = await hearFromLostSession(monitor, userId, parsed.data, monitor.now());
      await state.starts.journaled();
      if (ends.failed.length > 0)
        req.log.warn({ failed: ends.failed }, "signal ends not announced");
      return fail(reply, 404, "monitor.session_not_found");
    }
    if (res === "ended") return fail(reply, 409, "monitor.session_ended");
    const session = monitor.state.sessions.get(userId, parsed.data.sessionId);
    let nudges: Awaited<ReturnType<typeof processSoftSignals>> = [];
    if (session) {
      const { events, sentAt } = parsed.data;
      // Hard signals first: a failing soft announcement must not lose them.
      const hard = await processHardSignals(monitor, session, events, sentAt, monitor.now());
      if (hard.failed.length > 0)
        req.log.warn({ failed: hard.failed }, "hard signals not recorded");
      // This sign of life, or a report in it, may end a signal.
      const ends = await announceSignalEnds(monitor, monitor.now());
      if (ends.failed.length > 0)
        req.log.warn({ failed: ends.failed }, "signal ends not announced");
      try {
        nudges = await processSoftSignals(monitor, session, events, monitor.now());
      } catch (err) {
        // The sign of life is recorded; a nudge that cannot be judged is only skipped.
        req.log.warn({ err }, "soft signals not processed");
      }
    }
    return {
      ok: true,
      data: { nudges: nudges.map((n) => ({ signal: n.signal, messageKey: n.messageKey })) },
    };
  });

  app.post("/sessions/:id/end", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const { id } = req.params as { id: string };
    const s = await endMonitoring(monitor, userId, id);
    if (!s) {
      await endLostSession(monitor, userId, id, monitor.now().toISOString());
      await state.breaks.journaled();
      return fail(reply, 404, "monitor.session_not_found");
    }
    return { ok: true, data: { sessionId: s.id, endedAt: s.endedAt } };
  });

  app.get("/sessions/:id/summary", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const id = (req.params as { id: string }).id;
    if (!monitor.state.sessions.get(userId, id))
      return fail(reply, 404, "monitor.session_not_found");
    try {
      if (!monitor.readSessionFaults) throw new Error("rules is not wired");
      const data = await summarizeSession(monitor, userId, id, monitor.readSessionFaults);
      return data ? { ok: true, data } : fail(reply, 404, "monitor.session_not_found");
    } catch (err) {
      req.log.warn({ err }, "session summary unavailable");
      return fail(reply, 503, "monitor.summary_unavailable");
    }
  });

  app.get("/tickets/open", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    return { ok: true, data: { ticket: await findOpenTicket(monitor, userId, monitor.now()) } };
  });

  app.post("/reasons", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const parsed = GiveReasonRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "monitor.invalid_request");
    const res = await giveReason(monitor, userId, parsed.data, monitor.now());
    if (!res.ok) {
      const status = { "ticket.not_found": 404, "ticket.not_open": 409 } as const;
      return fail(
        reply,
        res.error === "monitor.tickets_unavailable" ? 503 : status[res.error],
        res.error,
      );
    }
    // Acknowledged only once the answer survives a restart, database or not.
    await state.tickets.journaled();
    const scoredAs = res.ticket.scoredAs;
    return {
      ok: true,
      data: {
        ticketId: res.ticket.id,
        state: res.ticket.state,
        scoredAs,
        ...(scoredAs === "silence" ? { messageKey: "monitor.reason.over_quota" } : {}),
      },
    };
  });

  const breakReply = (
    reply: { code(n: number): unknown },
    res: Awaited<ReturnType<typeof startBreak>>,
  ) => {
    if (res.ok) {
      return { ok: true, data: { breakId: res.break.id, allowedUntil: res.break.allowedUntil } };
    }
    return fail(reply, res.error === "session.not_found" ? 404 : 409, res.error);
  };
  app.post("/breaks/start", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const parsed = StartBreakRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "monitor.invalid_request");
    const input = { sessionId: parsed.data.sessionId, kind: "manual" as const };
    const res = await startBreak(monitor, userId, input, monitor.now());
    // Acknowledged only once the pause survives a restart, database or not.
    await state.breaks.journaled();
    return breakReply(reply, res);
  });
  /**
   * In-process port for pomodoro and meal breaks until schedule's break state is consumed (#389).
   * Deliberately not an HTTP route: a user-facing call must not choose its own break length.
   */
  app.decorate("startScheduledBreak", (userId: string, sessionId: string, minutes: number) =>
    startBreak(monitor, userId, { sessionId, kind: "scheduled", minutes }, monitor.now()),
  );
  app.post("/breaks/end", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "monitor.unauthenticated");
    const parsed = StartBreakRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "monitor.invalid_request");
    const res = await endBreak(monitor, userId, parsed.data.sessionId, monitor.now());
    await state.breaks.journaled();
    return breakReply(reply, res);
  });

  /** Entry for the scheduler and the dev-runner clock; `now` is a parameter. */
  app.decorate("runGapCheck", (at: Date) => runGapCheck(monitor, at));
  app.decorate("runLateStartCheck", (at: Date) => runLateStartCheck(monitor, at));
  app.decorate("runUrgentJob", (at: Date) => runUrgentJob(monitor, at));
  app.addHook("onClose", async () => {
    await state.signals.flush();
    await state.starts.flush();
    await state.breaks.flush();
    await state.tickets.flush();
  });
  app.decorate("monitorState", state);
  app.decorate("onScheduleSession", async (event: EventEnvelope) => {
    try {
      await followScheduleSession(monitor, event);
    } finally {
      // The event is acknowledged when this resolves. A database outage never holds it back.
      await state.starts.journaled();
      await state.breaks.journaled();
    }
  });
  app.decorate("onWeekClosed", (event: EventEnvelope) => reviewWeek(monitor, event));
  app.decorate("onSpecialMode", (event: EventEnvelope) => trackSpecialMode(monitor, event));
  app.decorate("onReplyReceived", (event: EventEnvelope) => answerTaper(monitor, event));
  app.decorate("supervisionOf", (userId: string) => {
    const r = state.supervision.get(userId);
    return {
      level: r?.level ?? SETTINGS["monitor.supervision_level"].default,
      cleanWeeks: r?.cleanWeeks ?? 0,
    };
  });
  /** Internal entry for the contracts envelope until the NATS bridge lands. */
  app.post("/events/week-closed", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "week.closed") {
      return fail(reply, 400, "monitor.invalid_request");
    }
    await reviewWeek(monitor, parsed.data as EventEnvelope);
    return { ok: true };
  });
  app.post("/jobs/gap-check", async () => ({
    ok: true,
    data: await runGapCheck(monitor, monitor.now()),
  }));
  app.post("/jobs/late-start", async () => ({
    ok: true,
    data: await runLateStartCheck(monitor, monitor.now()),
  }));
  app.post("/jobs/urgent", async () => ({
    ok: true,
    data: await runUrgentJob(monitor, monitor.now()),
  }));
  return app;
}
