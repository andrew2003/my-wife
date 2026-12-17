import {
  ListFaultsResponseSchema,
  OpenReasonTicketResponseSchema,
  PauseSessionResponseSchema,
  ReasonKindSchema,
  ResumeSessionResponseSchema,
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

export type ReasonKind = z.infer<typeof ReasonKindSchema>;
/** Every reason the monitor accepts, in contract order. */
export const REASON_KINDS: readonly ReasonKind[] = ReasonKindSchema.options;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** A running focus session as the screen needs it; times are UTC ms. */
export interface FocusSession extends SessionClock {
  id: string;
  startedAtMs: number;
  durationMinutes: number;
  phase: "work" | "break" | "done";
  /** Length of the break that follows the work phase, from the user's pomodoro settings. */
  breakMinutes: number;
}

/** Share of the work time still to run, from 1 to 0; pauses do not count. */
export function ringFraction(remainingSeconds: number, durationMinutes: number): number {
  return Math.min(1, Math.max(0, remainingSeconds / (durationMinutes * 60)));
}

/** Percentage of the work phase already elapsed. */
export function pomodoroPercent(remainingSeconds: number, durationMinutes: number): number {
  return Math.round((1 - ringFraction(remainingSeconds, durationMinutes)) * 100);
}

/** Whole seconds left to answer an urgent prompt; never negative. */
export function urgentSecondsLeft(deadlineMs: number, serverNowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - serverNowMs) / 1000));
}

/** How many items happened at or after the session start. */
export function countSince(items: { occurredAt: string }[], sinceMs: number): number {
  return items.filter((i) => Date.parse(i.occurredAt) >= sinceMs).length;
}

export type RunningSession =
  { status: "found"; sessionId: string } | { status: "none" } | { status: "error" };

/**
 * Finds the running session: of the given task, or, when the screen is opened without one, of a
 * task in progress today, preferring one with time left over one that has run out. A day is read
 * both as the UTC date (checklist days) and as the date in the user's time zone (timetable days).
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
      const days = new Set([utcDate(now), localDayAndTime(now, zone).day]);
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
      // A task in progress without a running session is normal; keep looking.
      if (res.status === 404) continue;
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

function toFocusSession(
  view: NonNullable<Awaited<ReturnType<typeof readSessionView>>>,
  beforeMs: number,
  afterMs: number,
): FocusSession {
  const breakMs = view.break ? Date.parse(view.break.endsAt) - Date.parse(view.break.startedAt) : 0;
  return {
    id: view.id,
    startedAtMs: Date.parse(view.startedAt),
    durationMinutes: view.durationMinutes,
    phase: view.phase,
    breakMinutes: Math.round(breakMs / 60_000),
    ...sessionClock(view, beforeMs, afterMs),
  };
}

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
    });
    const view = await readSessionView(res);
    return view ? toFocusSession(view, before, clock.now()) : null;
  } catch {
    return null;
  }
}

/** Faults recorded since the session began (read from the fault ledger). Null on failure. */
export async function loadFaultCount(
  sinceMs: number,
  doFetch: FetchLike = fetch,
): Promise<number | null> {
  try {
    const res = await doFetch("/api/faults", { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = ListFaultsResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return null;
    return countSince(parsed.data.data.faults, sinceMs);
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

/** Stops the work session, then ends monitoring. */
export async function finishEarly(sessionId: string, doFetch: FetchLike = fetch): Promise<boolean> {
  const stopped = await post(doFetch, `/api/sessions/${encodeURIComponent(sessionId)}/stop`);
  const ended = await post(doFetch, `/api/monitor/sessions/${encodeURIComponent(sessionId)}/end`);
  return stopped && ended;
}

export interface LeaveReason {
  kind: ReasonKind;
  /** Open reason ticket, when an urgent prompt exists; without one only the session ends. */
  ticketId: string | null;
}

/** Leaving is allowed at any time; the reason is sent first so it counts. */
export async function leaveWithReason(
  sessionId: string,
  reason: LeaveReason,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  if (reason.ticketId) {
    await post(doFetch, "/api/monitor/reasons", { ticketId: reason.ticketId, kind: reason.kind });
  }
  return finishEarly(sessionId, doFetch);
}

export interface OpenTicket {
  ticketId: string;
  /**
   * Server time (UTC ms) when the current escalation stage ends: the chat delay first, then the
   * silence deadline.
   */
  answerByMs: number;
}

/** Reads the open urgent ticket, if any; no ticket and any failure both mean "none". */
export async function loadOpenTicket(doFetch: FetchLike = fetch): Promise<OpenTicket | null> {
  try {
    const res = await doFetch("/api/monitor/tickets/open", { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = OpenReasonTicketResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return null;
    const t = parsed.data.data.ticket;
    return t ? { ticketId: t.id, answerByMs: Date.parse(t.answerBy) } : null;
  } catch {
    return null;
  }
}
