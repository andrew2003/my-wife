import { randomUUID } from "node:crypto";
import {
  SETTINGS,
  SoftSignalSchema,
  type FocusEventSchema,
  type TicketSignal,
  type SettingKey,
  type EventEnvelope,
  type EventPayload,
  type Locale,
  type MessageRef,
  type SupervisionLevel,
  type OutboundMessage,
  type ReasonKindSchema,
  type MonitoringProfileSchema,
  type ReasonTicketStateSchema,
} from "@my-wife/contracts";
import type { SupervisionStore } from "./tapering";
import type { OpenSignal, SignalStore } from "./signals";
import {
  noteSessionTime,
  openSessionRecord,
  type SessionStart,
  type StartStore,
} from "./session-starts";
import { SessionUnknownError } from "./readers";
import type { AccountStanding, FocusSessionStatus, SessionOutcome } from "./readers";
import { decideReasonOutcome, localWeekStart } from "./reason-quota";

type Profile = (typeof MonitoringProfileSchema)["_output"];
type ReasonKind = (typeof ReasonKindSchema)["_output"];
type SoftSignal = (typeof SoftSignalSchema)["_output"];
type FocusEvent = (typeof FocusEventSchema)["_output"];
type TicketState = (typeof ReasonTicketStateSchema)["_output"];

const SECOND_MS = 1000;

/** One monitoring session; the server owns every timestamp (browser clock values are advisory). */
export interface MonitoringSession {
  id: string;
  userId: string;
  taskId: string | null;
  profile: Profile;
  deviceId: string;
  startedAt: string;
  endedAt: string | null;
  /** Server time of the last heartbeat; the session start counts as the first sign of life. */
  lastHeartbeatAt: string;
  /**
   * Set on a session opened from `session.started`: no device has reported yet, so there is no
   * heartbeat to miss. The first heartbeat of a monitored profile clears it.
   */
  awaitingHeartbeat?: boolean;
  /** Set on a session opened from `session.started`; `schedule` knows whether it still runs. */
  followsSchedule?: boolean;
  /** Server time of the first camera signal (first heartbeat) of a camera session. */
  firstSignalAt?: string;
  /** Time of the latest resume of the focus session; a pause from before it is over. */
  resumedAt?: string;
}

export interface ReasonTicket {
  id: string;
  userId: string;
  sessionId: string;
  signal: TicketSignal;
  /** Stable key of the signal occurrence; one ticket per key. */
  signalRef: string;
  state: TicketState;
  /** Server time the gap started (the last sign of life). */
  occurredAt: string;
  /** Set when the signal had already ended as the ticket opened; else see `SignalStore`. */
  signalEndedAt?: string;
  createdAt: string;
  /** Set when the user answers (`reason.given`). */
  answeredAt?: string;
  reasonKind?: ReasonKind;
  reasonText?: string;
  /** How the answer is scored: an honest reason, or silence (quota used up). Set with the answer. */
  scoredAs?: "honest" | "silence";
  /** Set when the chat message went out (state `escalated`). */
  escalatedAt?: string;
  /** Set when the silence delay passed (state `expired`). */
  expiredAt?: string;
}

/** An urgent message record. `delivered` is true once notify accepted it. */
export interface UrgentMessage {
  id: string;
  userId: string;
  ticketId: string;
  class: "urgent";
  message: MessageRef;
  locale: Locale;
  sourceService: "monitor";
  isWakeUp: false;
  createdAt: string;
  delivered: boolean;
  /** Server time notify accepted the first send; the minimum gap counts from it. */
  sentAt?: string;
  /** Set once the minimum gap held the message: it may then be sent past the silence limit. */
  heldByGap?: boolean;
  /** The first failed send of a held message since its turn came; cleared while it waits again. */
  failedSince?: string;
  /** Set once a held message kept failing for too long: it is never sent. */
  givenUp?: boolean;
}

/** Ports: Drizzle stores replace the in-memory ones without touching the logic below. */
export interface SessionStore {
  add(s: MonitoringSession): void;
  get(userId: string, id: string): MonitoringSession | undefined;
  activeForUser(userId: string): MonitoringSession | undefined;
  allActive(): MonitoringSession[];
  forUser(userId: string): MonitoringSession[];
}
/** Call `save` after changing a ticket or message in place, or a restart forgets the change. */
export interface TicketStore {
  add(t: ReasonTicket): void;
  save(t: ReasonTicket): void;
  /** False until the tickets stored before this process are known. */
  ready(): boolean;
  /** Resolves once every change so far survives a restart, or could not be written; never rejects. */
  journaled(): Promise<void>;
  /** Loads the stored tickets and writes what is not stored; never throws. */
  flush(): Promise<void>;
  hasRef(signalRef: string): boolean;
  get(userId: string, id: string): ReasonTicket | undefined;
  all(): ReasonTicket[];
}
export interface UrgentStore {
  add(m: UrgentMessage): void;
  save(m: UrgentMessage): void;
  all(): UrgentMessage[];
}

export function createMemorySessionStore(): SessionStore {
  const sessions = new Map<string, MonitoringSession>();
  return {
    add: (s) => void sessions.set(s.id, s),
    get: (userId, id) => {
      const s = sessions.get(id);
      return s && s.userId === userId ? s : undefined;
    },
    activeForUser: (userId) =>
      [...sessions.values()].find((s) => s.userId === userId && s.endedAt === null),
    allActive: () => [...sessions.values()].filter((s) => s.endedAt === null),
    forUser: (userId) => [...sessions.values()].filter((s) => s.userId === userId),
  };
}
export function createMemoryTicketStore(): TicketStore {
  const tickets: ReasonTicket[] = [];
  return {
    add: (t) => void tickets.push(t),
    save: () => {},
    ready: () => true,
    journaled: async () => {},
    flush: async () => {},
    hasRef: (ref) => tickets.some((t) => t.signalRef === ref),
    get: (userId, id) => tickets.find((t) => t.id === id && t.userId === userId),
    all: () => [...tickets],
  };
}
export function createMemoryUrgentStore(): UrgentStore {
  const messages: UrgentMessage[] = [];
  return { add: (m) => void messages.push(m), save: () => {}, all: () => [...messages] };
}

/** A nudge given for a soft signal. It is a hint only: no ticket, no fault, no urgent message. */
export interface Nudge {
  /** Stable key of the signal occurrence; one nudge per key. */
  signalRef: string;
  userId: string;
  sessionId: string;
  signal: SoftSignal;
  messageKey: string;
  createdAt: string;
}
export interface NudgeStore {
  add(n: Nudge): void;
  hasRef(signalRef: string): boolean;
  all(): Nudge[];
}
export function createMemoryNudgeStore(): NudgeStore {
  const nudges: Nudge[] = [];
  return {
    add: (n) => void nudges.push(n),
    hasRef: (ref) => nudges.some((n) => n.signalRef === ref),
    all: () => [...nudges],
  };
}

/**
 * A pause of monitoring. `manual` breaks use the daily quota; `scheduled` ones (pomodoro, meal) do
 * not. A `schedule` one mirrors a pause of the focus session, which `schedule` counts and ends.
 */
export interface Break {
  id: string;
  userId: string;
  sessionId: string;
  kind: "manual" | "scheduled" | "schedule";
  startedAt: string;
  /** Server time the allowed break ends; absence counts from here. */
  allowedUntil: string;
  endedAt: string | null;
}
/** Call `save` after changing a pause in place, or a restart forgets the change. */
export interface BreakStore {
  add(b: Break): void;
  save(b: Break): void;
  remove(id: string): void;
  all(): Break[];
  /** False until the pauses stored before this process are known. */
  ready(): boolean;
  /** Runs `apply` once the stored pauses are known: at once when they are. */
  whenReady(apply: () => void): void;
  /** Resolves once every change so far survives a restart, or could not be written; never rejects. */
  journaled(): Promise<void>;
  /** Loads the stored pauses and writes what is not stored; never throws. */
  flush(): Promise<void>;
}
export function createMemoryBreakStore(): BreakStore {
  const breaks: Break[] = [];
  return {
    add: (b) => void breaks.push(b),
    save: () => {},
    ready: () => true,
    whenReady: (apply) => apply(),
    journaled: async () => {},
    flush: async () => {},
    remove: (id) => {
      const i = breaks.findIndex((b) => b.id === id);
      if (i >= 0) breaks.splice(i, 1);
    },
    all: () => [...breaks],
  };
}

/**
 * A platform outage or an admin-declared incident that can waive a gap. The platform detects
 * server and network outages itself (internal health log); browser-reported values are never used.
 */
export interface Outage {
  id: string;
  source: "incident" | "platform";
  startedAt: string;
  /** `null` while it is still going on. */
  endedAt: string | null;
}

/** Audit record: this gap was waived because it overlaps this outage. One per signal. */
export interface OutageWaiver {
  signalRef: string;
  userId: string;
  sessionId: string;
  outageId: string;
  source: Outage["source"];
  gapStartedAt: string;
  gapEndedAt: string;
  marginSeconds: number;
  recordedAt: string;
}
export interface WaiverStore {
  add(w: OutageWaiver): void;
  all(): OutageWaiver[];
}
export function createMemoryWaiverStore(): WaiverStore {
  const waivers = new Map<string, OutageWaiver>();
  return {
    add: (w) => void waivers.set(w.signalRef, w),
    all: () => [...waivers.values()],
  };
}

/** Server-side heartbeat history: server times only, never the browser clock. */
export interface HeartbeatStore {
  add(sessionId: string, at: string): void;
  list(sessionId: string): string[];
}
export function createMemoryHeartbeatStore(): HeartbeatStore {
  const bySession = new Map<string, string[]>();
  return {
    add: (id, at) => void bySession.set(id, [...(bySession.get(id) ?? []), at]),
    list: (id) => [...(bySession.get(id) ?? [])],
  };
}

/** Aggregates heartbeat times into presence intervals; a pause of `gapMs` or more starts a new one. */
export function presenceIntervals(
  times: readonly string[],
  gapMs: number,
): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const t of [...times].sort()) {
    const last = out[out.length - 1];
    if (last && Date.parse(t) - Date.parse(last.to) < gapMs) last.to = t;
    else out.push({ from: t, to: t });
  }
  return out;
}

export interface MonitorState {
  heartbeats: HeartbeatStore;
  waivers: WaiverStore;
  breaks: BreakStore;
  nudges: NudgeStore;
  sessions: SessionStore;
  tickets: TicketStore;
  /** Signals whose end `rules` has not been told; durable in production. */
  signals: SignalStore;
  /** Session starts and ends; durable in production, so a restart raises no `late_start`. */
  starts: StartStore;
  urgent: UrgentStore;
  supervision: SupervisionStore;
}

/** Whom an urgent message is for, and the escalation stage it is sent at. */
export interface UrgentRecipient {
  userId: string;
  channel: "web" | "chat";
}

export interface MonitorDeps {
  state: MonitorState;
  /** Clock for request handlers only; the gap check takes `now` as a parameter. */
  now: () => Date;
  /** Server time this process started; sessions it does not hold were lost before it. */
  bootedAt: number;
  publish: (event: EventEnvelope) => void | Promise<void>;
  /** Reads the user's settings; every answer falls back to its registry default. */
  readSettings: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  locale: Locale;
  /** Hands an urgent message to notify; throws unless notify reports it delivered. */
  sendUrgent: (message: OutboundMessage, to: UrgentRecipient) => Promise<void>;
  /** Declared incidents and platform outages that apply to the user; none until wired. */
  listOutages: (userId: string) => Promise<readonly Outage[]>;
  /** Asks `schedule` about a focus session; absent where `monitor` runs alone. */
  readFocusSession?: (userId: string, sessionId: string) => Promise<FocusSessionStatus>;
  /** Monitored blocks whose start has passed and that are still worth checking; none until schedule is wired. */
  listMonitoredBlocks: (now: Date) => Promise<readonly MonitoredBlock[]>;
  /**
   * The account standing of a user. Only an `active` account with a signed commitment is judged for
   * a late start; absent where `monitor` runs alone. Throws when it cannot be read.
   */
  readAccountStanding?: (userId: string) => Promise<AccountStanding>;
  /** The faults of one focus session from rules; throws when rules cannot be asked. */
  readSessionFaults?: (
    userId: string,
    sessionId: string,
  ) => Promise<readonly { points: number; signalRef?: string }[]>;
  /** How the focus session ended, from schedule; the summary falls back when it throws or is absent. */
  readSessionOutcome?: (userId: string, sessionId: string) => Promise<SessionOutcome>;
}

/**
 * A block with the monitored flag, as `schedule` reports it. `dayOff` and `leaveGranted` are
 * facts schedule owns (a timetable day off, a granted leave request); monitor only reads them.
 */
export interface MonitoredBlock {
  blockId: string;
  userId: string;
  /** The block's name in the user's timetable; data, never an instruction. */
  title?: string;
  startsAt: string;
  endsAt: string;
  dayOff: boolean;
  leaveGranted: boolean;
}

function envelope(
  now: Date,
  id: string,
  type: string,
  userId: string,
  payload: unknown,
): EventEnvelope {
  return {
    id,
    type,
    occurredAt: now.toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  } as EventEnvelope;
}

export type StartResult =
  | { ok: true; session: MonitoringSession }
  | { ok: false; error: "session.already_active" | "camera.permission_blocked" };

/** The level in force: the reviewed record, else the user's setting, else the registry default. */
async function supervisionLevelOf(deps: MonitorDeps, userId: string): Promise<SupervisionLevel> {
  const stored = deps.state.supervision.get(userId)?.level;
  if (stored) return stored;
  const def = SETTINGS["monitor.supervision_level"];
  const parsed = def.schema.safeParse(
    (await deps.readSettings(userId))["monitor.supervision_level"],
  );
  return parsed.success ? parsed.data : def.default;
}

/** Only one session per user is active; a second device is refused. */
export async function startMonitoring(
  deps: MonitorDeps,
  userId: string,
  input: {
    taskId: string | null;
    profile: Profile;
    deviceId: string;
    cameraPermission?: "granted" | "blocked";
  },
): Promise<StartResult> {
  if (deps.state.sessions.activeForUser(userId)) {
    return { ok: false, error: "session.already_active" };
  }
  // The camera is mandatory only at level `full` (Q-0014 point 6); other levels use the checklist.
  if (
    input.profile === "camera" &&
    input.cameraPermission === "blocked" &&
    (await supervisionLevelOf(deps, userId)) === "full"
  ) {
    return { ok: false, error: "camera.permission_blocked" };
  }
  const now = deps.now();
  const session: MonitoringSession = {
    id: randomUUID(),
    userId,
    taskId: input.taskId,
    profile: input.profile,
    deviceId: input.deviceId,
    startedAt: now.toISOString(),
    endedAt: null,
    lastHeartbeatAt: now.toISOString(),
  };
  deps.state.sessions.add(session);
  deps.state.heartbeats.add(session.id, session.startedAt);
  recordSessionOpened(deps, session);
  await deps.publish(
    envelope(now, `monitor-session-started-${session.id}`, "monitor.session_started", userId, {
      sessionId: session.id,
      taskId: input.taskId,
    }),
  );
  return { ok: true, session };
}

/** Stores what a restart must not forget about a session that was just opened. */
export function recordSessionOpened(deps: MonitorDeps, s: MonitoringSession): void {
  openSessionRecord(
    deps.state.starts,
    {
      sessionId: s.id,
      userId: s.userId,
      // A camera session counts from its first camera signal only.
      ...(s.profile === "camera" ? {} : { startedAt: s.startedAt }),
      heartbeats: s.profile === "camera",
    },
    s.startedAt,
  );
}

/** Records a sign of life at the server time; the browser's `sentAt` is never used. */
export function recordHeartbeat(
  deps: MonitorDeps,
  userId: string,
  sessionId: string,
): "ok" | "not_found" | "ended" {
  const s = deps.state.sessions.get(userId, sessionId);
  if (!s) return "not_found";
  if (s.endedAt !== null) return "ended";
  if (s.profile === "camera" || s.profile === "checklist_only") s.awaitingHeartbeat = false;
  s.lastHeartbeatAt = deps.now().toISOString();
  if (s.profile === "camera" && s.firstSignalAt === undefined) {
    s.firstSignalAt = s.lastHeartbeatAt;
    noteSessionTime(deps.state.starts, userId, s.id, { startedAt: s.firstSignalAt });
  }
  deps.state.heartbeats.add(s.id, s.lastHeartbeatAt);
  return "ok";
}

export async function endMonitoring(
  deps: MonitorDeps,
  userId: string,
  sessionId: string,
): Promise<MonitoringSession | undefined> {
  const s = deps.state.sessions.get(userId, sessionId);
  if (!s) return undefined;
  if (s.endedAt === null) {
    const now = deps.now();
    s.endedAt = now.toISOString();
    noteSessionTime(deps.state.starts, userId, s.id, { endedAt: s.endedAt });
    await deps.publish(
      envelope(now, `monitor-session-ended-${s.id}`, "monitor.session_ended", userId, {
        sessionId: s.id,
        endedAt: s.endedAt,
      }),
    );
    await announceSignalEnds(deps, now);
  }
  return s;
}

/**
 * When each session of the user started and ended, from memory and from what was stored before a
 * restart. A camera session starts with its first signal. A session lost in a restart and never
 * ended counts as running until the first process that no longer held it started, or until its
 * latest heartbeat since: a later restart does not move that end.
 */
function sessionRuns(deps: MonitorDeps, userId: string): { start: number; end: number | null }[] {
  const held = deps.state.sessions.forUser(userId);
  const stored = deps.state.starts.all().filter((r) => r.userId === userId);
  const ids = new Set([...held.map((s) => s.id), ...stored.map((r) => r.sessionId)]);
  const runs: { start: number; end: number | null }[] = [];
  for (const id of ids) {
    const s = deps.state.sessions.get(userId, id);
    const record = stored.find((r) => r.sessionId === id);
    const counted = s && (s.profile === "camera" ? s.firstSignalAt : s.startedAt);
    // Stored first: a session opened again by a redelivered event started when it first did.
    const start = Date.parse(record?.startedAt ?? counted ?? "");
    if (Number.isNaN(start)) continue;
    const endedAt = s ? s.endedAt : (record?.endedAt ?? null);
    let end = endedAt === null ? null : Date.parse(endedAt);
    if (!s && end === null) {
      const lost = record?.lostAt === undefined ? deps.bootedAt : Date.parse(record.lostAt);
      end = Math.max(lost, Date.parse(record?.lastSignAt ?? "") || 0);
    }
    runs.push({ start, end });
  }
  return runs;
}

/** Stores, once, that this process started without the sessions it finds still open. */
export function markLostSessions(deps: MonitorDeps): void {
  const lostAt = new Date(deps.bootedAt).toISOString();
  deps.state.starts.whenReady(() => {
    for (const r of deps.state.starts.all()) {
      if (r.endedAt !== undefined || r.lostAt !== undefined) continue;
      if (!deps.state.sessions.get(r.userId, r.sessionId)) {
        deps.state.starts.put({ ...r, lostAt });
      }
    }
  });
}

/**
 * Asks `schedule` about the sessions lost in a restart that began before the block and have no end
 * here. An end it knows is stored. `alive` is true when such a session still runs and needs no
 * camera, or is paused; a camera session that runs but is silent proves nothing. `unanswered` is
 * true when `schedule` could not be asked. A session `schedule` does not have keeps what is known.
 */
async function askAboutLostSessions(deps: MonitorDeps, userId: string, blockStart: number) {
  const found = { alive: false, unanswered: false };
  if (!deps.readSessionOutcome) return found;
  const doubtful = deps.state.starts
    .all()
    .filter(
      (r) =>
        r.userId === userId &&
        r.endedAt === undefined &&
        r.startedAt !== undefined &&
        Date.parse(r.startedAt) <= blockStart &&
        !deps.state.sessions.get(userId, r.sessionId),
    );
  for (const r of doubtful) {
    try {
      const { endedAt } = await deps.readSessionOutcome(userId, r.sessionId);
      if (endedAt !== null) await endLostSession(deps, userId, r.sessionId, endedAt);
      else if (!r.heartbeats) found.alive = true;
      else if ((await deps.readFocusSession?.(userId, r.sessionId)) === "paused") {
        found.alive = true;
      }
    } catch (err) {
      if (!(err instanceof SessionUnknownError)) found.unanswered = true;
    }
  }
  return found;
}

/**
 * The end of a signal as far as it is known by `now`: for a lost heartbeat the next sign of life,
 * for a late start the first start of the block, else the end of the block; for a browser signal
 * what the browser reported. The end of the session closes what is still open. A session lost in
 * a restart of `monitor` is over once the user starts another one.
 */
function signalEnd(deps: MonitorDeps, o: OpenSignal, now: Date): string | undefined {
  if (o.endedAt !== undefined) return o.endedAt;
  const occurred = Date.parse(o.occurredAt);
  if (o.signal === "late_start") {
    const blockEnd = Date.parse(o.blockEndsAt!);
    // A start stored before a restart may be the end of this signal.
    if (!deps.state.starts.ready()) return undefined;
    const [first] = sessionRuns(deps, o.userId)
      .map((s) => s.start)
      .filter((at) => at > occurred)
      .sort((a, b) => a - b);
    const end = first !== undefined && first < blockEnd ? first : blockEnd;
    return end < blockEnd || now.getTime() >= blockEnd ? new Date(end).toISOString() : undefined;
  }
  const session = deps.state.sessions.get(o.userId, o.sessionId);
  if (!session) {
    const next = deps.state.sessions
      .forUser(o.userId)
      .map((s) => Date.parse(s.startedAt))
      .filter((at) => at > occurred)
      .sort((a, b) => a - b)[0];
    return next === undefined ? undefined : new Date(next).toISOString();
  }
  const back =
    o.signal === "heartbeat_lost"
      ? deps.state.heartbeats.list(o.sessionId).find((at) => at > o.occurredAt)
      : undefined;
  return back ?? session.endedAt ?? undefined;
}

/** Keeps the first end known for a signal that still waits for one. */
function noteSignalEnd(deps: MonitorDeps, signalRef: string, endedAt: string) {
  const open = deps.state.signals.get(signalRef);
  if (open && open.endedAt === undefined) deps.state.signals.put({ ...open, endedAt });
}

/**
 * Idempotent: publishes `fault.signal_ended` once for every signal whose end became known after
 * its fault was detected. A failed publish is retried by the next run with the same event id.
 */
export async function announceSignalEnds(
  deps: MonitorDeps,
  now: Date,
): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  // A stored signal may already have an earlier end than the one this process would give.
  if (!deps.state.signals.ready()) return { failed };
  for (const o of deps.state.signals.all()) {
    const endedAt = signalEnd(deps, o, now);
    if (endedAt === undefined) continue;
    noteSignalEnd(deps, o.signalRef, endedAt);
    try {
      await deps.publish(
        envelope(now, `fault-signal-ended-${o.signalRef}`, "fault.signal_ended", o.userId, {
          signalRef: o.signalRef,
          endedAt,
        }),
      );
      deps.state.signals.remove(o.signalRef);
    } catch {
      failed.push(o.signalRef);
    }
  }
  return { failed };
}

/** The signals of a session this process does not know: it was lost in a restart. */
const lostSignals = (deps: MonitorDeps, userId: string, sessionId: string) =>
  deps.state.sessions.get(userId, sessionId)
    ? []
    : deps.state.signals
        .all()
        .filter(
          (o) => o.userId === userId && o.sessionId === sessionId && o.signal !== "late_start",
        );

/** The session lost in a restart is over at `endedAt`, which ends what was still open in it. */
export async function endLostSession(
  deps: MonitorDeps,
  userId: string,
  sessionId: string,
  endedAt: string,
): Promise<{ failed: string[] }> {
  if (!deps.state.sessions.get(userId, sessionId)) {
    noteSessionTime(deps.state.starts, userId, sessionId, { endedAt });
  }
  deps.state.signals.whenReady(() => {
    for (const o of lostSignals(deps, userId, sessionId)) {
      const at = Math.max(Date.parse(o.occurredAt), Date.parse(endedAt));
      noteSignalEnd(deps, o.signalRef, new Date(at).toISOString());
    }
  });
  // The end of the session ends the pauses it was lost in.
  if (!deps.state.sessions.get(userId, sessionId)) {
    await endStoredBreaks(deps, userId, sessionId, endedAt);
  }
  return announceSignalEnds(deps, deps.now());
}

/**
 * Ends, at `at`, the open pauses of a session this process does not hold: it was lost in a restart.
 * While the stored pauses are unknown this is done when they are loaded.
 */
export async function endStoredBreaks(
  deps: MonitorDeps,
  userId: string,
  sessionId: string,
  at: string,
  applies: (b: Break) => boolean = () => true,
): Promise<void> {
  const announce = async (b: Break) =>
    deps.publish(envelope(deps.now(), `break-ended-${b.id}`, "break.ended", userId, { sessionId }));
  const ready = deps.state.breaks.ready();
  const ended: Break[] = [];
  deps.state.breaks.whenReady(() => {
    for (const b of openBreaks(deps, sessionId)) {
      if (b.userId !== userId || !applies(b)) continue;
      b.endedAt = Date.parse(b.allowedUntil) < Date.parse(at) ? b.allowedUntil : at;
      deps.state.breaks.save(b);
      ended.push(b);
      // Loaded later: nobody waits for this announcement any more.
      if (!ready) void announce(b).catch(() => undefined);
    }
  });
  if (ready) for (const b of ended) await announce(b);
}

/** A browser time shifted by the clock difference seen in `sentAt`, never later than `now`. */
const serverTime = (iso: string, sentAt: string, notBefore: number, now: Date) =>
  Math.min(
    now.getTime(),
    Math.max(notBefore, Date.parse(iso) + now.getTime() - Date.parse(sentAt)),
  );

/**
 * A heartbeat of a session lost in a restart: it is the sign of life that ends a lost heartbeat,
 * and it may report the end of a browser signal. Nothing else is judged.
 */
export async function hearFromLostSession(
  deps: MonitorDeps,
  userId: string,
  beat: { sessionId: string; sentAt: string; events: FocusEvent[] },
  now: Date,
): Promise<{ failed: string[] }> {
  // Heartbeats come from the camera session screen: this may be its first signal.
  const at = now.toISOString();
  const { starts } = deps.state;
  const counts = (r: SessionStart) => r.userId === userId && r.endedAt === undefined;
  const known = starts.get(beat.sessionId);
  // Once the stored records are known, a session without one is not journaled at all.
  const mayCount = !starts.ready() || (known !== undefined && counts(known));
  if (mayCount && known?.startedAt === undefined) {
    starts.journal({ userId, sessionId: beat.sessionId, startedAt: at });
  }
  starts.whenReady(() => {
    const record = starts.get(beat.sessionId);
    if (!record || !counts(record)) return starts.settle(beat.sessionId);
    starts.put({ ...record, startedAt: record.startedAt ?? at, lastSignAt: at });
  });
  deps.state.signals.whenReady(() => {
    for (const o of lostSignals(deps, userId, beat.sessionId)) {
      if (o.signal === "heartbeat_lost") {
        noteSignalEnd(deps, o.signalRef, now.toISOString());
        continue;
      }
      const report = beat.events.find(
        (e) => `${e.type}-${beat.sessionId}-${e.startedAt}` === o.signalRef,
      );
      if (report?.endedAt === undefined) continue;
      const end = serverTime(report.endedAt, beat.sentAt, Date.parse(o.occurredAt), now);
      noteSignalEnd(deps, o.signalRef, new Date(end).toISOString());
    }
  });
  return announceSignalEnds(deps, now);
}

/** `monitor.ambiguous_confidence_below`: results under it never count (spec 21, section 1). */
async function minimumConfidence(deps: MonitorDeps, userId: string): Promise<number> {
  const answer = (await deps.readSettings(userId))["monitor.ambiguous_confidence_below"];
  return typeof answer === "number" && answer >= 0 && answer <= 1
    ? answer
    : SETTINGS["monitor.ambiguous_confidence_below"].default;
}

/**
 * Soft signals (looking away, head down, yawn, drowsy) only nudge (principle 3): each accepted
 * event is announced as `focus.signal_detected` (soft class) and answered with a nudge key the
 * client turns into a locale text. Nothing here opens a ticket, an urgent message or a fault.
 * Events below `monitor.ambiguous_confidence_below` are ignored; a repeat of the same event
 * (session, signal, start time) gives no second nudge. Hard signals: `processHardSignals`.
 */
export async function processSoftSignals(
  deps: MonitorDeps,
  session: MonitoringSession,
  events: FocusEvent[],
  now: Date,
): Promise<Nudge[]> {
  const minConfidence = await minimumConfidence(deps, session.userId);
  const given: Nudge[] = [];
  // Nothing is signalled while a pause or break runs.
  const paused = openBreaks(deps, session.id).some((b) => Date.parse(b.allowedUntil) > +now);
  if (paused) return given;
  for (const e of events) {
    const parsed = SoftSignalSchema.safeParse(e.type);
    if (!parsed.success || parsed.data === "late_night") continue;
    if (e.confidence < minConfidence) continue;
    const signalRef = `${parsed.data}-${session.id}-${e.startedAt}`;
    if (deps.state.nudges.hasRef(signalRef)) continue;
    await deps.publish(
      envelope(now, `focus-signal-${signalRef}`, "focus.signal_detected", session.userId, {
        sessionId: session.id,
        signal: parsed.data,
        signalClass: "soft",
        startedAt: e.startedAt,
        confidence: e.confidence,
      }),
    );
    const nudge: Nudge = {
      signalRef,
      userId: session.userId,
      sessionId: session.id,
      signal: parsed.data,
      messageKey: `monitor.nudge.${parsed.data}`,
      createdAt: now.toISOString(),
    };
    deps.state.nudges.add(nudge);
    given.push(nudge);
  }
  return given;
}

type PositiveKey =
  | "monitor.break_max_minutes"
  | "monitor.heartbeat_missing_seconds"
  | "monitor.no_face_seconds"
  | "monitor.tab_away_seconds"
  | "monitor.urgent_chat_after_seconds"
  | "monitor.urgent_silent_fault_after_seconds"
  | "monitor.urgent_min_gap_minutes";

/** `monitor.outage_gap_margin_seconds`: zero is allowed; invalid answers fall back to the default. */
async function outageMarginSeconds(deps: MonitorDeps, userId: string): Promise<number> {
  const answer = (await deps.readSettings(userId))["monitor.outage_gap_margin_seconds"];
  return typeof answer === "number" && Number.isInteger(answer) && answer >= 0
    ? answer
    : SETTINGS["monitor.outage_gap_margin_seconds"].default;
}

/**
 * Signals this process could not judge when they were due, because what was stored before a restart
 * was still unknown.
 */
const heldBack = new WeakMap<MonitorState, Set<string>>();

function holdBack(deps: MonitorDeps, signalRef: string) {
  const refs = heldBack.get(deps.state) ?? new Set<string>();
  heldBack.set(deps.state, refs.add(signalRef));
}

/**
 * True when the gap [start, end] overlaps an outage widened by the margin on both sides (edges
 * inclusive; an open outage lasts until now). The first overlapping outage is recorded as the
 * audit cause, once per signal. Rules turns the flag into `waived_system`.
 *
 * A signal held back is such an outage too: its ticket and prompt come late, while `rules` counts
 * the silence limit from the time of the fact. The time of the fact is not changed.
 */
async function overlapsOutage(
  deps: MonitorDeps,
  t: Pick<ReasonTicket, "userId" | "signalRef" | "sessionId" | "occurredAt">,
  gapEnd: Date,
): Promise<boolean> {
  const margin = await outageMarginSeconds(deps, t.userId);
  const marginMs = margin * SECOND_MS;
  const gapStart = Date.parse(t.occurredAt);
  const hit: Pick<Outage, "id" | "source"> | undefined = heldBack.get(deps.state)?.has(t.signalRef)
    ? { id: `monitor-storage-${new Date(deps.bootedAt).toISOString()}`, source: "platform" }
    : (await deps.listOutages(t.userId)).find(
        (o) =>
          Date.parse(o.startedAt) - marginMs <= gapEnd.getTime() &&
          (o.endedAt === null || Date.parse(o.endedAt) + marginMs >= gapStart),
      );
  if (!hit) return false;
  deps.state.waivers.add({
    signalRef: t.signalRef,
    userId: t.userId,
    sessionId: t.sessionId,
    outageId: hit.id,
    source: hit.source,
    gapStartedAt: t.occurredAt,
    gapEndedAt: gapEnd.toISOString(),
    marginSeconds: margin,
    recordedAt: gapEnd.toISOString(),
  });
  return true;
}

/** A positive integer setting, or the registry default when the answer is missing or invalid. */
async function positiveSetting(
  deps: MonitorDeps,
  userId: string,
  key: PositiveKey,
): Promise<number> {
  const answer = (await deps.readSettings(userId))[key];
  return typeof answer === "number" && Number.isInteger(answer) && answer > 0
    ? answer
    : SETTINGS[key].default;
}
const MINUTE_MS = 60 * SECOND_MS;

/** The breaks not yet closed; one may be past its allowed end (the gap check needs that case). */
export const openBreaks = (deps: MonitorDeps, sessionId: string) =>
  deps.state.breaks.all().filter((b) => b.sessionId === sessionId && b.endedAt === null);

/** Same UTC calendar day; the user's time zone is not known to monitor yet (see decisions.md). */
const sameDay = (a: string, b: Date) => a.slice(0, 10) === b.toISOString().slice(0, 10);

export type BreakResult =
  | { ok: true; break: Break }
  | {
      ok: false;
      error:
        | "session.not_found"
        | "break.already_running"
        | "break.quota_exceeded"
        | "break.not_running";
    };

/**
 * Starts a pause. A manual pause lasts up to `monitor.break_max_minutes` and at most
 * `monitor.breaks_per_day` start per day (beyond that: `break.quota_exceeded`, normal monitoring
 * continues). A scheduled pause (pomodoro break, meal block) lasts its planned `minutes` and
 * uses no quota. Announced as `break.started`; state changes after the event is published.
 */
export async function startBreak(
  deps: MonitorDeps,
  userId: string,
  input: { sessionId: string; kind: "manual" | "scheduled"; minutes?: number },
  now: Date,
): Promise<BreakResult> {
  const s = deps.state.sessions.get(userId, input.sessionId);
  if (!s || s.endedAt !== null) return { ok: false, error: "session.not_found" };
  const [open] = openBreaks(deps, s.id);
  if (open) {
    // A break past its allowed end no longer blocks a new one; it is closed without a sign of life.
    if (Date.parse(open.allowedUntil) > now.getTime()) {
      return { ok: false, error: "break.already_running" };
    }
    await deps.publish(
      envelope(now, `break-ended-${open.id}`, "break.ended", userId, { sessionId: s.id }),
    );
    open.endedAt = open.allowedUntil;
    deps.state.breaks.save(open);
  }
  const maxMinutes = await positiveSetting(deps, userId, "monitor.break_max_minutes");
  let minutes = maxMinutes;
  if (input.kind === "manual") {
    const answer = (await deps.readSettings(userId))["monitor.breaks_per_day"];
    const perDay =
      typeof answer === "number" && Number.isInteger(answer) && answer >= 0
        ? answer
        : SETTINGS["monitor.breaks_per_day"].default;
    const today = deps.state.breaks
      .all()
      .filter((b) => b.userId === userId && b.kind === "manual" && sameDay(b.startedAt, now));
    if (today.length >= perDay) return { ok: false, error: "break.quota_exceeded" };
  } else {
    minutes = input.minutes ?? maxMinutes;
  }
  const b: Break = {
    id: randomUUID(),
    userId,
    sessionId: s.id,
    kind: input.kind,
    startedAt: now.toISOString(),
    allowedUntil: new Date(now.getTime() + minutes * MINUTE_MS).toISOString(),
    endedAt: null,
  };
  // Stored before publishing so a concurrent start sees it; undone if the event is not sent.
  deps.state.breaks.add(b);
  try {
    await deps.publish(
      envelope(now, `break-started-${b.id}`, "break.started", userId, {
        sessionId: s.id,
        maxMinutes: minutes,
      }),
    );
  } catch (err) {
    deps.state.breaks.remove(b.id);
    throw err;
  }
  return { ok: true, break: b };
}

/** Ends the running pause; the end counts as a sign of life, so normal monitoring resumes from it. */
export async function endBreak(
  deps: MonitorDeps,
  userId: string,
  sessionId: string,
  now: Date,
): Promise<BreakResult> {
  const s = deps.state.sessions.get(userId, sessionId);
  if (!s || s.endedAt !== null) return { ok: false, error: "session.not_found" };
  // A pause of the focus session is ended by `schedule` only.
  const b = openBreaks(deps, s.id).find((open) => open.kind !== "schedule");
  if (!b) return { ok: false, error: "break.not_running" };
  await deps.publish(
    envelope(now, `break-ended-${b.id}`, "break.ended", userId, { sessionId: s.id }),
  );
  b.endedAt = now.toISOString();
  deps.state.breaks.save(b);
  s.lastHeartbeatAt = now.toISOString();
  deps.state.heartbeats.add(s.id, s.lastHeartbeatAt);
  return { ok: true, break: b };
}

/** A lost heartbeat is scored as the fault type `camera_off` (spec 21, section 2). */
const FAULT_TYPE_OF_SIGNAL = {
  heartbeat_lost: "camera_off",
  late_start: "late_start",
  camera_off: "camera_off",
  no_face: "no_face",
  tab_away: "tab_away",
} as const;

type FaultBlock = NonNullable<EventPayload<"fault.detected">["block"]>;

/** The longest block title `fault.detected` accepts. */
const BLOCK_TITLE_MAX = 200;

/**
 * The block facts of a late start. `actualAt` is the first start after the grace period and before
 * the block's end; null while the user has not started. Undefined when the block has no title.
 */
function lateStartBlock(deps: MonitorDeps, b: MonitoredBlock, deadline: number) {
  // A cut must not leave half of a surrogate pair behind.
  const title = b.title?.slice(0, BLOCK_TITLE_MAX).replace(/[\uD800-\uDBFF]$/, "");
  if (!title) return undefined;
  const starts = sessionRuns(deps, b.userId)
    .map((s) => s.start)
    .filter((start) => start > deadline && start < Date.parse(b.endsAt));
  return {
    title,
    expectedAt: b.startsAt,
    actualAt: starts.length > 0 ? new Date(Math.min(...starts)).toISOString() : null,
  } satisfies FaultBlock;
}

/** `fault.detected` at ticket open: no reason yet, so rules keeps the fault in `pending_reason`. */
async function publishFaultDetected(
  deps: MonitorDeps,
  t: ReasonTicket,
  now: Date,
  block?: FaultBlock,
) {
  await deps.publish(
    envelope(now, `fault-detected-${t.signalRef}`, "fault.detected", t.userId, {
      signalRef: t.signalRef,
      type: FAULT_TYPE_OF_SIGNAL[t.signal],
      occurredAt: t.occurredAt,
      signalEndedAt: t.signalEndedAt ?? null,
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: await overlapsOutage(deps, t, now),
      // A late-start ticket belongs to a block, not to a session.
      ...(t.signal === "late_start" ? {} : { sessionId: t.sessionId }),
      ...(block ? { block } : {}),
    }),
  );
}

const gapSeconds = (deps: MonitorDeps, userId: string) =>
  positiveSetting(deps, userId, "monitor.heartbeat_missing_seconds");

/** Stores the ticket with its urgent message, which `runUrgentJob` delivers. */
function openTicket(
  deps: MonitorDeps,
  ticket: ReasonTicket,
  message: MessageRef,
  blockEndsAt?: string,
) {
  deps.state.tickets.add(ticket);
  const { signalRef, userId, sessionId, signal, occurredAt, signalEndedAt } = ticket;
  if (signalEndedAt === undefined) {
    // A restored signal of the same episode keeps an end it already has.
    deps.state.signals.put({
      signalRef,
      userId,
      sessionId,
      signal,
      occurredAt,
      ...(blockEndsAt === undefined ? {} : { blockEndsAt }),
      ...deps.state.signals.get(signalRef),
    });
  } else {
    noteSignalEnd(deps, signalRef, signalEndedAt);
  }
  deps.state.urgent.add({
    id: randomUUID(),
    userId: ticket.userId,
    ticketId: ticket.id,
    class: "urgent",
    message,
    locale: deps.locale,
    sourceService: "monitor",
    isWakeUp: false,
    createdAt: ticket.createdAt,
    delivered: false,
  });
}

/** During a break the gap starts at the end of the allowed break (never retroactive). */
const lastSignOfLife = (deps: MonitorDeps, s: MonitoringSession) =>
  openBreaks(deps, s.id).reduce(
    (last, b) => (Date.parse(b.allowedUntil) > Date.parse(last) ? b.allowedUntil : last),
    s.lastHeartbeatAt,
  );

/**
 * A signal of a session is judged only when the tickets and pauses stored before a restart are
 * known: without them an episode already reported is reported again, or one inside a pause counts.
 */
const storedSignalsKnown = (deps: MonitorDeps) =>
  deps.state.tickets.ready() && deps.state.breaks.ready();

/**
 * Idempotent job. For every active session with no heartbeat for the configured gap it opens one
 * reason ticket and stores one urgent message. `fault.detected` is emitted when the ticket opens
 * (type `camera_off`, reason `none`), so the fault is `pending_reason` from the first second. The
 * event goes out before any state changes, so a failed publish is retried by the next run with the
 * same event id. `now` is a parameter; this code never reads the system clock.
 *
 * The gap of a focus session is confirmed with `schedule` first: a session it no longer runs (the
 * end was lost in a restart) is closed without a fault, and time it reports as paused does not
 * count. While `schedule` cannot be asked, nothing opens.
 */
export async function runGapCheck(
  deps: MonitorDeps,
  now: Date,
): Promise<{ tickets: string[]; failed: string[] }> {
  const result = { tickets: [] as string[], failed: [] as string[] };
  // Writes a database outage held back.
  void deps.state.signals.flush();
  void deps.state.breaks.flush();
  void deps.state.tickets.flush();
  // Late starts whose block is over, and ends an earlier publish did not get through.
  result.failed.push(...(await announceSignalEnds(deps, now)).failed);
  for (const s of deps.state.sessions.allActive()) {
    if (s.awaitingHeartbeat) continue;
    try {
      const seconds = await gapSeconds(deps, s.userId);
      const lastSign = lastSignOfLife(deps, s);
      if (now.getTime() - Date.parse(lastSign) < seconds * SECOND_MS) continue;
      const signalRef = `heartbeat_lost-${s.id}-${lastSign}`;
      if (deps.state.tickets.hasRef(signalRef)) continue;
      if (s.followsSchedule && deps.readFocusSession) {
        const status = await deps.readFocusSession(s.userId, s.id);
        if (status === "over") await endMonitoring(deps, s.userId, s.id);
        if (status === "paused") s.lastHeartbeatAt = now.toISOString();
        // Also when a heartbeat or the end arrived while asking.
        if (status !== "running" || s.endedAt !== null) continue;
        if (lastSignOfLife(deps, s) !== lastSign) continue;
      }
      const ticket: ReasonTicket = {
        id: randomUUID(),
        userId: s.userId,
        sessionId: s.id,
        signal: "heartbeat_lost",
        signalRef,
        state: "open",
        occurredAt: lastSign,
        createdAt: now.toISOString(),
      };
      if (!storedSignalsKnown(deps)) {
        holdBack(deps, signalRef);
        throw new Error("stored tickets or pauses unknown");
      }
      // They may have been loaded only while this gap was judged.
      if (deps.state.tickets.hasRef(signalRef)) continue;
      await publishFaultDetected(deps, ticket, now);
      openTicket(deps, ticket, { key: "monitor.urgent.heartbeat_lost", params: { seconds } });
      result.tickets.push(ticket.id);
    } catch {
      result.failed.push(s.id);
    }
  }
  return result;
}

/** The hard signals a browser reports, with the profiles they apply to and their duration setting. */
const CLIENT_HARD_SIGNALS = {
  camera_off: { profiles: ["camera"], secondsKey: null },
  no_face: { profiles: ["camera"], secondsKey: "monitor.no_face_seconds" },
  tab_away: { profiles: ["camera", "checklist_only"], secondsKey: "monitor.tab_away_seconds" },
} as const;

const isClientHardSignal = (type: string): type is keyof typeof CLIENT_HARD_SIGNALS =>
  Object.hasOwn(CLIENT_HARD_SIGNALS, type);

type Span = [from: number, to: number];

/** The parts of `span` that lie outside every break of the session. */
function outsideBreaks(deps: MonitorDeps, sessionId: string, span: Span): Span[] {
  let free: Span[] = [span];
  for (const b of deps.state.breaks.all()) {
    if (b.sessionId !== sessionId) continue;
    const from = Date.parse(b.startedAt);
    const allowed = Date.parse(b.allowedUntil);
    const to = b.endedAt === null ? allowed : Math.min(Date.parse(b.endedAt), allowed);
    free = free.flatMap(([x, y]): Span[] => {
      if (to < x || from > y) return [[x, y]];
      const rest: Span[] = [];
      if (x < from) rest.push([x, from]);
      if (y > to) rest.push([to, y]);
      return rest;
    });
  }
  return free;
}

/**
 * Hard signals reported in a heartbeat (`camera_off`, `no_face`, `tab_away`) each open one reason
 * ticket, one urgent message and `fault.detected` (reason `none`), once per occurrence (session,
 * signal, reported start). Nothing opens for an ambiguous result, for time inside a break or
 * pause, or before the episode has lasted the signal's duration setting. Browser times are
 * shifted by the clock difference seen in `sentAt` and kept between session start and `now`.
 * A failed publish leaves no ticket: the user is not penalised for a server failure.
 */
export async function processHardSignals(
  deps: MonitorDeps,
  session: MonitoringSession,
  events: FocusEvent[],
  sentAt: string,
  now: Date,
): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  const sessionStart = Date.parse(session.startedAt);
  const serverMs = (iso: string) => serverTime(iso, sentAt, sessionStart, now);
  for (const e of events) {
    const signal = e.type;
    if (!isClientHardSignal(signal)) continue;
    const { profiles, secondsKey } = CLIENT_HARD_SIGNALS[signal];
    if (!(profiles as readonly Profile[]).includes(session.profile)) continue;
    const signalRef = `${signal}-${session.id}-${e.startedAt}`;
    try {
      const reportedEnd =
        e.endedAt === undefined
          ? undefined
          : new Date(Math.max(serverMs(e.startedAt), serverMs(e.endedAt))).toISOString();
      if (deps.state.tickets.hasRef(signalRef)) {
        // A later report of a known episode only brings its end.
        if (reportedEnd !== undefined) noteSignalEnd(deps, signalRef, reportedEnd);
        continue;
      }
      if (e.confidence < (await minimumConfidence(deps, session.userId))) continue;
      const start = serverMs(e.startedAt);
      const end = Math.max(start, e.endedAt === undefined ? now.getTime() : serverMs(e.endedAt));
      const free = outsideBreaks(deps, session.id, [start, end]);
      const seconds = secondsKey ? await positiveSetting(deps, session.userId, secondsKey) : 0;
      // An ongoing episode lasts until now; it counts on a later heartbeat if still too short.
      const counted = free.find(([from, to]) => to - from >= seconds * SECOND_MS);
      if (!counted) continue;
      if (!storedSignalsKnown(deps)) {
        // The end of a stored signal is kept; a new one is judged on a later heartbeat.
        if (reportedEnd !== undefined) {
          deps.state.signals.whenReady(() => noteSignalEnd(deps, signalRef, reportedEnd));
        }
        holdBack(deps, signalRef);
        throw new Error("stored tickets or pauses unknown");
      }
      // They may have been loaded only while this episode was judged.
      if (deps.state.tickets.hasRef(signalRef)) {
        if (reportedEnd !== undefined) noteSignalEnd(deps, signalRef, reportedEnd);
        continue;
      }
      const ticket: ReasonTicket = {
        id: randomUUID(),
        userId: session.userId,
        sessionId: session.id,
        signal,
        signalRef,
        state: "open",
        occurredAt: new Date(counted[0]).toISOString(),
        createdAt: now.toISOString(),
        // Known when the fault is detected, so no second event follows.
        ...(reportedEnd === undefined ? {} : { signalEndedAt: reportedEnd }),
      };
      await publishFaultDetected(deps, ticket, now);
      // A concurrent heartbeat with the same event may have stored it meanwhile.
      if (deps.state.tickets.hasRef(signalRef)) continue;
      openTicket(deps, ticket, {
        key: `monitor.urgent.${signal}`,
        params: secondsKey ? { seconds } : {},
      });
    } catch {
      failed.push(signalRef);
    }
  }
  return { failed };
}

/**
 * Idempotent job. A monitored block opens one reason ticket, one urgent message and
 * `fault.detected` (type `late_start`, reason `none`) when no camera signal arrived within
 * `monitor.late_start_grace_minutes` of its start. A camera session counts once its first
 * heartbeat arrived; a phone checklist session counts from its start. Nothing is created at a
 * supervision level other than `full`, on a day off, or for a granted leave. Under an incident the
 * fault is still emitted with `overlapsOutage` and rules waives it. The ticket's `sessionId` is the
 * block id. `now` is a parameter; this code never reads the system clock.
 */
export async function runLateStartCheck(
  deps: MonitorDeps,
  now: Date,
): Promise<{ tickets: string[]; failed: string[] }> {
  const result = { tickets: [] as string[], failed: [] as string[] };
  // Loads the stored starts and tickets, or writes what a database outage held back.
  void deps.state.starts.flush();
  void deps.state.tickets.flush();
  // The standing is read once per user in a run, however many blocks the user has.
  const standings = new Map<string, ReturnType<NonNullable<MonitorDeps["readAccountStanding"]>>>();
  for (const b of await deps.listMonitoredBlocks(now)) {
    try {
      if (b.dayOff || b.leaveGranted) continue;
      if (deps.readAccountStanding) {
        // Setup creates monitored rows before the commitment is signed: those are not judged.
        let pending = standings.get(b.userId);
        if (!pending) {
          pending = deps.readAccountStanding(b.userId);
          standings.set(b.userId, pending);
        }
        const standing = await pending;
        if (standing.state !== "active" || !standing.commitmentSigned) continue;
      }
      const signalRef = `late_start-${b.blockId}`;
      if (deps.state.tickets.hasRef(signalRef)) continue;
      const answer = (await deps.readSettings(b.userId))["monitor.late_start_grace_minutes"];
      const grace =
        typeof answer === "number" && Number.isInteger(answer) && answer > 0
          ? answer
          : SETTINGS["monitor.late_start_grace_minutes"].default;
      const deadline = Date.parse(b.startsAt) + grace * MINUTE_MS;
      if (now.getTime() < deadline) continue;
      if ((await supervisionLevelOf(deps, b.userId)) !== "full") continue;
      const lost = await askAboutLostSessions(deps, b.userId, Date.parse(b.startsAt));
      const running =
        lost.alive ||
        sessionRuns(deps, b.userId).some(
          // A camera block counts as started only after the first camera signal.
          (s) => s.start <= deadline && (s.end === null || s.end > Date.parse(b.startsAt)),
        );
      if (running) continue;
      // Without the stored starts an on-time user cannot be told apart: judged on a later run.
      if (!deps.state.starts.ready()) {
        holdBack(deps, signalRef);
        throw new Error("session starts unknown");
      }
      // Nor without the answer about a lost session.
      if (lost.unanswered) throw new Error("lost session unknown");
      // Nor can a block reported before a restart be told apart without the stored tickets.
      if (!deps.state.tickets.ready()) {
        holdBack(deps, signalRef);
        throw new Error("tickets unknown");
      }
      // They may have been loaded only while this block was judged.
      if (deps.state.tickets.hasRef(signalRef)) continue;
      const ticket: ReasonTicket = {
        id: randomUUID(),
        userId: b.userId,
        sessionId: b.blockId,
        signal: "late_start",
        signalRef,
        state: "open",
        occurredAt: b.startsAt,
        createdAt: now.toISOString(),
      };
      await publishFaultDetected(deps, ticket, now, lateStartBlock(deps, b, deadline));
      openTicket(
        deps,
        ticket,
        { key: "monitor.urgent.late_start", params: { minutes: grace } },
        b.endsAt,
      );
      result.tickets.push(ticket.id);
    } catch {
      result.failed.push(b.blockId);
    }
  }
  return result;
}

export type GiveReasonResult =
  | { ok: true; ticket: ReasonTicket }
  | { ok: false; error: "ticket.not_found" | "ticket.not_open" | "monitor.tickets_unavailable" };

/** Honest reasons of this type the user already used in the local week of the fault. */
async function honestReasonsUsed(deps: MonitorDeps, t: ReasonTicket, kind: ReasonKind) {
  const settings = await deps.readSettings(t.userId);
  const zoneAnswer = settings["calendar.time_zone"];
  const dayAnswer = settings["calendar.week_start_day"];
  const validZone = (z: unknown): z is string => {
    if (typeof z !== "string") return false;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: z });
      return true;
    } catch {
      return false;
    }
  };
  const timeZone = validZone(zoneAnswer) ? zoneAnswer : SETTINGS["calendar.time_zone"].default;
  const dayDef = SETTINGS["calendar.week_start_day"];
  const parsedDay = dayDef.schema.safeParse(dayAnswer);
  const weekStartDay = parsedDay.success ? parsedDay.data : dayDef.default;
  const week = (iso: string) => localWeekStart(new Date(iso), timeZone, weekStartDay);
  const thisWeek = week(t.occurredAt);
  return deps.state.tickets
    .all()
    .filter(
      (o) =>
        o.id !== t.id &&
        o.userId === t.userId &&
        o.reasonKind === kind &&
        o.scoredAs === "honest" &&
        week(o.occurredAt) === thisWeek,
    ).length;
}

async function reasonQuota(deps: MonitorDeps, userId: string): Promise<number> {
  const answer = (await deps.readSettings(userId))["reason.quota_per_week"];
  return typeof answer === "number" && Number.isInteger(answer) && answer >= 0
    ? answer
    : SETTINGS["reason.quota_per_week"].default;
}

/**
 * The user answers a ticket that is still `open` or `escalated`; a repeat or a late answer is
 * refused. Until the stored tickets are known nothing is scored or rejected: the user tries again.
 */
export async function giveReason(
  deps: MonitorDeps,
  userId: string,
  input: { ticketId: string; kind: ReasonKind; text?: string },
  now: Date,
): Promise<GiveReasonResult> {
  if (!deps.state.tickets.ready()) {
    // Not awaited: a request never waits for a database that may be down.
    void deps.state.tickets.flush();
    return { ok: false, error: "monitor.tickets_unavailable" };
  }
  const t = deps.state.tickets.get(userId, input.ticketId);
  if (!t) return { ok: false, error: "ticket.not_found" };
  if (t.state !== "open" && t.state !== "escalated") return { ok: false, error: "ticket.not_open" };
  const outcome = decideReasonOutcome(
    await reasonQuota(deps, userId),
    await honestReasonsUsed(deps, t, input.kind),
  );
  const previous = { ...t };
  t.state = "answered";
  t.answeredAt = now.toISOString();
  t.reasonKind = input.kind;
  t.scoredAs = outcome;
  if (input.text) t.reasonText = input.text;
  try {
    await deps.publish(
      envelope(now, `reason-given-${t.id}`, "reason.given", userId, {
        ticketId: t.id,
        signalRef: t.signalRef,
        kind: input.kind,
        givenAt: t.answeredAt,
      }),
    );
    // The fault already exists since the ticket opened; rules consumes `reason.given` and scores it.
  } catch (err) {
    // The answer is not recorded unless it was announced; the user can answer again.
    Object.assign(t, previous);
    delete t.answeredAt;
    delete t.reasonKind;
    delete t.reasonText;
    delete t.scoredAs;
    // The urgent job may have stored the ticket with the answer in the meantime.
    deps.state.tickets.save(t);
    throw err;
  }
  deps.state.tickets.save(t);
  return { ok: true, ticket: t };
}

/**
 * The ticket the user can still answer whose deadline comes first. `answerBy` is the end of the
 * current escalation stage: the web prompt countdown (chat delay from ticket creation), then the
 * silence deadline (from the delivered first send, else from ticket creation). A ticket past that
 * deadline counts as expired, delivered or not and whether or not the urgent job has run.
 */
export async function findOpenTicket(
  deps: MonitorDeps,
  userId: string,
  now: Date,
): Promise<{ id: string; signal: TicketSignal; answerBy: string } | null> {
  const unanswered = deps.state.tickets
    .all()
    .filter((t) => t.userId === userId && (t.state === "open" || t.state === "escalated"));
  if (unanswered.length === 0) return null;
  const delayMs = async (key: PositiveKey) =>
    (await positiveSetting(deps, userId, key)) * SECOND_MS;
  const chatMs = await delayMs("monitor.urgent_chat_after_seconds");
  const silentMs = await delayMs("monitor.urgent_silent_fault_after_seconds");
  const messages = deps.state.urgent.all();
  const answerable = unanswered.flatMap((t) => {
    const msg = messages.find((m) => m.ticketId === t.id);
    const sentAt = msg?.delivered ? (msg.sentAt ?? msg.createdAt) : t.createdAt;
    const silentBy = Date.parse(sentAt) + silentMs;
    if (now.getTime() >= silentBy) return [];
    const chatBy = Date.parse(t.createdAt) + chatMs;
    const answerBy = t.state === "open" && now.getTime() < chatBy ? chatBy : silentBy;
    return [{ id: t.id, signal: t.signal, answerBy }];
  });
  const due = answerable.sort((a, b) => a.answerBy - b.answerBy)[0];
  return due ? { ...due, answerBy: new Date(due.answerBy).toISOString() } : null;
}

async function sendUrgentOnce(
  deps: MonitorDeps,
  signalRef: string,
  msg: UrgentMessage,
  channel: "web" | "chat",
  now: Date,
): Promise<boolean> {
  // Sent only once a restart would know the ticket, so that it is not sent for it again.
  await deps.state.tickets.journaled();
  try {
    await deps.sendUrgent(
      {
        id: msg.id,
        class: "urgent",
        message: msg.message,
        locale: msg.locale,
        sourceService: "monitor",
        isWakeUp: false,
        createdAt: msg.createdAt,
      },
      { userId: msg.userId, channel },
    );
  } catch {
    return false;
  }
  // Announce first: if this throws the message stays undelivered and the next run resends
  // (same message id, same event id) instead of losing `urgent.sent`.
  await deps.publish(
    envelope(now, `urgent-sent-${msg.ticketId}-${channel}`, "urgent.sent", msg.userId, {
      ticketId: msg.ticketId,
      signalRef,
      channel,
    }),
  );
  msg.delivered = true;
  msg.sentAt ??= now.toISOString();
  deps.state.urgent.save(msg);
  await deps.state.tickets.journaled();
  return true;
}

/**
 * When the time to ask about a ticket starts: its creation, or the end of a pause of its session
 * that began before that time ran out, because nothing is sent during a pause.
 */
function askableFrom(deps: MonitorDeps, t: ReasonTicket, limitMs: number): number {
  let from = Date.parse(t.createdAt);
  const pauses = deps.state.breaks
    .all()
    .filter((b) => b.userId === t.userId && b.sessionId === t.sessionId)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  for (const b of pauses) {
    if (Date.parse(b.startedAt) >= from + limitMs) break;
    from = Math.max(from, Date.parse(b.endedAt ?? b.allowedUntil));
  }
  return from;
}

function clearFailedSince(deps: MonitorDeps, msg: UrgentMessage) {
  if (msg.failedSince === undefined) return;
  delete msg.failedSince;
  deps.state.urgent.save(msg);
}

/** A held message whose sends kept failing for `sendMs` is given up. */
function noteFailedSend(deps: MonitorDeps, msg: UrgentMessage, sendMs: number, now: Date) {
  msg.failedSince ??= now.toISOString();
  if (now.getTime() - Date.parse(msg.failedSince) >= sendMs) msg.givenUp = true;
  deps.state.urgent.save(msg);
}

/**
 * True when a first message must no longer be sent. A message the gap held may wait for its turn
 * past `sendMs`, but an outage or a huge backlog must not send it stale: it is dropped once it was
 * given up, or at the shortest time a fault can be answered in. That time is the registry default of
 * `fault.min_answer_hours`: a lowered setting must not drop questions about faults already held.
 */
function tooLateToAsk(
  deps: MonitorDeps,
  t: ReasonTicket,
  msg: UrgentMessage,
  sendMs: number,
  now: Date,
): boolean {
  if (!msg.heldByGap) return now.getTime() - askableFrom(deps, t, sendMs) >= sendMs;
  if (msg.givenUp) return true;
  const hours = SETTINGS["fault.min_answer_hours"].default;
  const maxMs = Math.max(hours * 3600 * SECOND_MS, sendMs);
  return now.getTime() - askableFrom(deps, t, maxMs) >= maxMs;
}

/**
 * Idempotent escalation job: (1) the first urgent message goes through notify (web banner) unless
 * another one went out within `monitor.urgent_min_gap_minutes`; (2) after the chat delay the same
 * message is sent as a chat message and the ticket is `escalated`; (3) after the silence delay a
 * ticket whose urgent message was delivered is `expired` with an informational `reason.expired`
 * (the fault exists since the ticket opened; rules times out a silent fault itself).
 * The chat delay counts from the ticket creation, the silence delay from the delivered first send.
 * A first message not delivered within the silence delay (at least the registry default) of the
 * creation, or of the end of a pause that held it, is never sent. One the minimum gap held may be
 * sent later, but not after its sends kept failing for that same delay as the head of the user's
 * queue, nor at the default `fault.min_answer_hours` of age. The gap applied here is never longer than the registry default.
 * Nothing is sent or escalated while the ticket's session is in a pause.
 * State changes after the events are published. `now` is a parameter.
 */
export async function runUrgentJob(deps: MonitorDeps, now: Date): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  const lastSent = new Map<string, number>();
  for (const m of deps.state.urgent.all()) {
    if (m.delivered) {
      const at = Date.parse(m.sentAt ?? m.createdAt);
      lastSent.set(m.userId, Math.max(lastSent.get(m.userId) ?? 0, at));
    }
  }
  /** Users whose first message already failed in this run: that one is the head of their queue. */
  const failing = new Set<string>();
  // Oldest first, so that the head stays the same also after a restart loaded them in any order.
  const oldestFirst = deps.state.tickets
    .all()
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const t of oldestFirst) {
    if (t.state !== "open" && t.state !== "escalated") continue;
    try {
      const msg = deps.state.urgent.all().find((m) => m.ticketId === t.id);
      const age = now.getTime() - Date.parse(t.createdAt);
      const silent = await positiveSetting(
        deps,
        t.userId,
        "monitor.urgent_silent_fault_after_seconds",
      );
      if (
        msg?.delivered &&
        now.getTime() - Date.parse(msg.sentAt ?? msg.createdAt) >= silent * SECOND_MS
      ) {
        await deps.publish(
          envelope(now, `reason-expired-${t.id}`, "reason.expired", t.userId, {
            ticketId: t.id,
            signalRef: t.signalRef,
          }),
        );
        t.state = "expired";
        t.expiredAt = now.toISOString();
        deps.state.tickets.save(t);
        continue;
      }
      if (!msg) continue;
      // Nothing is sent while it is not known whether a pause from before a restart still runs.
      // The ticket of a late start names a block, which is never paused.
      if (t.signal !== "late_start" && !deps.state.breaks.ready()) continue;
      if (openBreaks(deps, t.sessionId).some((b) => Date.parse(b.allowedUntil) > +now)) {
        // A pause is not time the message failed to get through.
        clearFailedSince(deps, msg);
        continue;
      }
      if (!msg.delivered) {
        // Too late to ask: the ticket can no longer be answered on the session screen. It stays as
        // it is, because expiring it would record a silence the user had no chance to break.
        // A limit below the default, even below the job tick, never shortens the time to send.
        const sendMs =
          Math.max(silent, SETTINGS["monitor.urgent_silent_fault_after_seconds"].default) *
          SECOND_MS;
        if (tooLateToAsk(deps, t, msg, sendMs, now)) continue;
        // A gap longer than the default would hold questions back past their fault's deadline,
        // where an unasked one costs nothing: the setting can only shorten it here.
        const minGap = Math.min(
          await positiveSetting(deps, t.userId, "monitor.urgent_min_gap_minutes"),
          SETTINGS["monitor.urgent_min_gap_minutes"].default,
        );
        const prev = lastSent.get(t.userId);
        if (prev !== undefined && now.getTime() - prev < minGap * 60 * SECOND_MS) {
          // Another message got through, so the earlier failures were no outage.
          clearFailedSince(deps, msg);
          if (!msg.heldByGap) {
            msg.heldByGap = true;
            deps.state.urgent.save(msg);
          }
          continue;
        }
        if (await sendUrgentOnce(deps, t.signalRef, msg, "web", now)) {
          lastSent.set(t.userId, now.getTime());
        } else {
          // Only the head has had its turn; those behind it are still waiting.
          if (failing.has(t.userId)) clearFailedSince(deps, msg);
          else if (msg.heldByGap) noteFailedSend(deps, msg, sendMs, now);
          failing.add(t.userId);
          failed.push(t.id);
        }
        continue;
      }
      const chatAfter = await positiveSetting(deps, t.userId, "monitor.urgent_chat_after_seconds");
      if (t.state === "open" && age >= chatAfter * SECOND_MS) {
        if (await sendUrgentOnce(deps, t.signalRef, msg, "chat", now)) {
          t.state = "escalated";
          t.escalatedAt = now.toISOString();
          deps.state.tickets.save(t);
          await deps.state.tickets.journaled();
        } else failed.push(t.id);
      }
    } catch {
      failed.push(t.id);
    }
  }
  return { failed };
}
