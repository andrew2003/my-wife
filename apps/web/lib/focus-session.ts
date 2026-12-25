import {
  ActiveSessionResponseSchema,
  OpenReasonTicketResponseSchema,
  PauseSessionResponseSchema,
  ReasonKindSchema,
  ResumeSessionResponseSchema,
  type TicketSignal,
} from "@my-wife/contracts";
import type { z } from "zod";
import { loadTimeZone } from "./budget-overview";
import { loadChecklist, utcDate } from "./checklist";
import {
  readSessionView,
  sessionClock,
  systemClock,
  type Clock,
  type SessionClock,
} from "./countdown";
import { localDayAndTime } from "./dashboard";
import { shiftDay } from "./schedule-screen";

export type ReasonKind = z.infer<typeof ReasonKindSchema>;
/** Every reason the monitor accepts, in contract order. */
export const REASON_KINDS: readonly ReasonKind[] = ReasonKindSchema.options;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** A running focus session as the screen needs it; times are UTC ms. */
export interface FocusSession extends SessionClock {
  id: string;
  taskId: string;
  /** 1-based pomodoro of the block this session is, and how many the block holds (ADR 0092). */
  pomodoroIndex: number;
  pomodoroCount: number;
  startedAtMs: number;
  durationMinutes: number;
  phase: "work" | "break" | "done";
  /** Length of the break that follows the work phase, from the user's pomodoro settings. */
  breakMinutes: number;
  /** The server's word that monitoring is paused; it survives a reload of the page. */
  monitoringPaused: boolean;
  /**
   * Work time never done by a session the server has ended; 0 after a natural end. Absent while it
   * is open. Its `remainingSeconds` is 0 either way, so it cannot say how much was worked.
   */
  unworkedSeconds?: number;
}

/**
 * True while no camera frame may be analysed: a user pause, a break, a server-side monitoring
 * pause, or a work clock that is not known to have time left. Read from the server session, so a
 * reloaded page starts held and stays held until the session says otherwise.
 */
export function analysisHeld(session: FocusSession, remainingSeconds: number): boolean {
  return (
    session.pause !== null ||
    session.monitoringPaused ||
    session.phase !== "work" ||
    remainingSeconds <= 0
  );
}

type Signal = "unknown" | "yes" | "no";

/** The "present" and "work tab open" rows: not measured (unknown) while the analysis is held. */
export function signalRows(input: {
  running: boolean;
  held: boolean;
  cameraRunning: boolean;
  modelReady: boolean;
  presence: "present" | "away";
  tabVisible: boolean;
  /** Under an open urgent prompt: why the clock stands still, and what opened the prompt. */
  halt?: "paused" | "break" | null;
  signal?: TicketSignal | null;
}): { presence: Signal; tabOpen: Signal } {
  // The missing face that opened the prompt stays known although nothing is measured.
  if (input.running && input.halt && input.signal === "no_face") {
    return { presence: "no", tabOpen: "unknown" };
  }
  if (!input.running || input.held) return { presence: "unknown", tabOpen: "unknown" };
  const camLive = input.cameraRunning && input.modelReady;
  return {
    presence: !camLive ? "unknown" : input.presence === "present" ? "yes" : "no",
    tabOpen: input.tabVisible ? "yes" : "no",
  };
}

/** Share of the work time still to run, from 1 to 0; pauses do not count. */
export function ringFraction(remainingSeconds: number, durationMinutes: number): number {
  return Math.min(1, Math.max(0, remainingSeconds / (durationMinutes * 60)));
}

/**
 * Share of the whole block already done, 0 to 100: the finished pomodoros plus the elapsed part of
 * this one. Without a session nothing has run.
 */
export function blockPercent(
  pomodoroIndex: number,
  pomodoroCount: number,
  remainingSeconds: number,
  durationMinutes: number,
): number {
  const elapsed = 1 - ringFraction(remainingSeconds, durationMinutes);
  const done = (Math.max(1, pomodoroIndex) - 1 + elapsed) / Math.max(1, pomodoroCount);
  return Math.round(Math.min(1, done) * 100);
}

/**
 * The Pomodoro bar of a session: an ended one stays at the time worked, an open one follows the
 * clock of the screen.
 */
export function sessionPercent(session: FocusSession, remainingSeconds: number): number {
  return blockPercent(
    session.pomodoroIndex,
    session.pomodoroCount,
    session.unworkedSeconds ?? remainingSeconds,
    session.durationMinutes,
  );
}

/** Whole seconds left to answer an urgent prompt; never negative. */
export function urgentSecondsLeft(deadlineMs: number, serverNowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - serverNowMs) / 1000));
}

export type RunningSession =
  { status: "found"; sessionId: string } | { status: "none" } | { status: "error" };

/** True for the answer of `GET /sessions/active` that says nothing is running. */
async function saysNoSession(res: Response): Promise<boolean> {
  const parsed = ActiveSessionResponseSchema.safeParse(await res.json());
  return res.ok && parsed.success && parsed.data.ok && parsed.data.data.session === null;
}

/**
 * Finds the running session: of the given task, or, when the screen is opened without one, of a
 * task in progress today or yesterday, preferring one with time left over one that has run out.
 * Task days are the user's local dates, and a running session keeps its task on its day past local
 * midnight, so both local days are read, and the UTC date as well.
 */
export async function findRunningSession(
  taskId: string | null,
  now: Date,
  doFetch: FetchLike = fetch,
): Promise<RunningSession> {
  try {
    let taskIds = taskId ? [taskId] : [];
    if (!taskId) {
      const zone = await loadTimeZone(doFetch);
      const today = localDayAndTime(now, zone).day;
      // The calendar day before, not 24 hours ago: a day can be shorter or longer than that.
      const days = new Set([today, shiftDay(today, -1), utcDate(now)]);
      const lists = await Promise.all([...days].map((day) => loadChecklist(day, doFetch)));
      if (lists.some((list) => !list.ok)) return { status: "error" };
      taskIds = lists.flatMap((list) =>
        list.tasks.filter((task) => task.state === "in_progress").map((task) => task.id),
      );
    }
    let ranOut: string | null = null;
    for (const id of new Set(taskIds)) {
      const res = await doFetch(`/api/sessions/active?taskId=${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      // A task without a running session is normal; keep looking.
      if (await saysNoSession(res.clone())) continue;
      const session = await readSessionView(res);
      if (!session) return { status: "error" };
      // A paused session has time left even when its planned end has passed.
      if (session.pause !== null || session.remainingSeconds > 0) {
        return { status: "found", sessionId: session.id };
      }
      ranOut ??= session.id;
    }
    return ranOut ? { status: "found", sessionId: ranOut } : { status: "none" };
  } catch {
    return { status: "error" };
  }
}

export function toFocusSession(
  view: NonNullable<Awaited<ReturnType<typeof readSessionView>>>,
  beforeMs: number,
  afterMs: number,
): FocusSession {
  const breakMs = view.break ? Date.parse(view.break.endsAt) - Date.parse(view.break.startedAt) : 0;
  // The planned end already carries every pause, so the gap to the real end is work not done.
  const unworkedSeconds =
    view.endedAt === null
      ? undefined
      : Math.max(0, Math.round((Date.parse(view.plannedEndAt) - Date.parse(view.endedAt)) / 1000));
  return {
    ...(unworkedSeconds === undefined ? {} : { unworkedSeconds }),
    id: view.id,
    taskId: view.taskId,
    pomodoroIndex: view.pomodoroIndex,
    pomodoroCount: view.pomodoroCount,
    startedAtMs: Date.parse(view.startedAt),
    durationMinutes: view.durationMinutes,
    phase: view.phase,
    breakMinutes: Math.round(breakMs / 60_000),
    monitoringPaused: view.monitoringPaused,
    ...sessionClock(view, beforeMs, afterMs),
  };
}

/**
 * A session read with no full answer after this long has failed. The screen shares one read at a
 * time, so a hung one would block every later read. A technical limit, not a user setting.
 */
export const SESSION_READ_TIMEOUT_MS = 5000;

/** The session on the screen, as far as a late answer needs to know it. */
export interface ShownSession {
  id: string;
  ended: boolean;
}

/** True while the session an action was sent for is still on screen and not ended. */
export const stillOpen = (shown: ShownSession | null, sentFor: string): boolean =>
  shown !== null && shown.id === sentFor && !shown.ended;

/** Reads one session from the schedule service; null on any failure. */
export async function loadFocusSession(
  sessionId: string,
  clock: Clock = systemClock,
  doFetch: FetchLike = fetch,
): Promise<FocusSession | null> {
  // No session id (the screen opened without one): nothing to ask the server for.
  if (sessionId === "") return null;
  try {
    const before = clock.now();
    const res = await doFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS),
    });
    // Inside the try: the signal also cuts off a body that never arrives.
    const view = await readSessionView(res);
    return view ? toFocusSession(view, before, clock.now()) : null;
  } catch {
    return null;
  }
}

const post = async (doFetch: FetchLike, url: string, body?: unknown): Promise<boolean> => {
  try {
    const res = await doFetch(url, {
      method: "POST",
      // Without a body no content type: the server rejects an empty JSON body.
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return res.ok;
  } catch {
    return false;
  }
};

/** The clock after a pause or resume, or the locale key that says why it did not happen. */
export type ClockChange =
  | { ok: true; session: FocusSession }
  | { ok: false; messageKey: "focus.pause_refused" | "focus.action_failed" };

async function changeClock(
  sessionId: string,
  action: "pause" | "resume",
  doFetch: FetchLike,
  clock: Clock,
): Promise<ClockChange> {
  const failed = { ok: false, messageKey: "focus.action_failed" } as const;
  try {
    const before = clock.now();
    // No body and so no content type: the server rejects an empty JSON body.
    const res = await doFetch(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`, {
      method: "POST",
    });
    // Every 409 of the pause route means the pause is not available.
    if (action === "pause" && res.status === 409) {
      return { ok: false, messageKey: "focus.pause_refused" };
    }
    const schema = action === "pause" ? PauseSessionResponseSchema : ResumeSessionResponseSchema;
    const parsed = schema.safeParse(await res.json());
    if (!res.ok || !parsed.success || !parsed.data.ok) return failed;
    return { ok: true, session: toFocusSession(parsed.data.data.session, before, clock.now()) };
  } catch {
    return failed;
  }
}

/** Pauses the work clock; the monitoring follows it on the server. */
export const pauseSession = (
  sessionId: string,
  doFetch: FetchLike = fetch,
  clock: Clock = systemClock,
) => changeClock(sessionId, "pause", doFetch, clock);

export const resumeSession = (
  sessionId: string,
  doFetch: FetchLike = fetch,
  clock: Clock = systemClock,
) => changeClock(sessionId, "resume", doFetch, clock);

/** Answers an open urgent ticket; true only when the server accepted it. */
export const giveReason = (ticketId: string, kind: ReasonKind, doFetch: FetchLike = fetch) =>
  post(doFetch, "/api/monitor/reasons", { ticketId, kind });

export interface OpenTicket {
  ticketId: string;
  /**
   * Server time (UTC ms) when the current escalation stage ends: the chat delay first, then the
   * silence deadline.
   */
  answerByMs: number;
  /** What opened the ticket; the prompt names it. Absent on older tickets. */
  signal: TicketSignal | null;
}

/** Reads the open urgent ticket, if any; no ticket and any failure both mean "none". */
export async function loadOpenTicket(doFetch: FetchLike = fetch): Promise<OpenTicket | null> {
  try {
    const res = await doFetch("/api/monitor/tickets/open", { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = OpenReasonTicketResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return null;
    const t = parsed.data.data.ticket;
    return t
      ? { ticketId: t.id, answerByMs: Date.parse(t.answerBy), signal: t.signal ?? null }
      : null;
  } catch {
    return null;
  }
}
