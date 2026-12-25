import { randomUUID } from "node:crypto";
import type { EventEnvelope, StopSessionRequest } from "@my-wife/contracts";
import { completeTask, startTask, type PlanDeps, type PlanTask } from "./plan";
import {
  MAX_BREAK_MINUTES,
  planBreak,
  pomodoroCount,
  type BreakKind,
  type BreakPlan,
  type PomodoroSettings,
} from "./pomodoro";

type ReasonKind = NonNullable<StopSessionRequest["reason"]>;

const MINUTE_MS = 60_000;

/**
 * A work session. The server owns both timestamps: the client clock is never trusted, and the
 * remaining time is always derived from `startedAt` and `durationMinutes`, never stored.
 */
export interface WorkSession {
  id: string;
  userId: string;
  taskId: string;
  /** UTC ISO time recorded by the server when the session started. */
  startedAt: string;
  durationMinutes: number;
  /** UTC ISO time; set when the planned end is reached or the user stops early. */
  endedAt: string | null;
  /** Claimed before `session.ended` is published, released on failure, so it is sent once. */
  endAnnounced: boolean;
  /** Break that follows if the pomodoro runs to its planned end; fixed at start from user settings. */
  pomodoroBreak: BreakPlan;
  /** Place of this pomodoro in its block, fixed at start from the block length and user settings. */
  pomodoroIndex?: number;
  pomodoroCount?: number;
  /** Why the user stopped early (Q-0029); unset on a natural end and on a stop with no reason. */
  stopReason?: ReasonKind;
  /** UTC ISO time the user stopped the session during its break; that break is gone (#1793). */
  breakLeftAt?: string;
  /** A forced carry cut the pomodoro short: the user did not finish it early (#1795). */
  endedByCarryOver?: boolean;
  /** Stopped early with no reason while the task stayed open: not finished early (#1813). */
  stoppedTaskOpen?: boolean;
  /** User pauses of the work clock, oldest first. */
  pauses?: SessionPause[];
}

export interface SessionPause {
  startedAt: string;
  /** UTC ISO time of the resume or stop; null while nobody closed it. */
  endedAt: string | null;
  /** The longest the pause may last (`monitor.break_max_minutes` at its start). */
  endsAt: string;
}

/** The pause that holds the clock at `atMs`: not closed and not past its longest length. */
const runningPause = (s: WorkSession, atMs: number) =>
  s.pauses?.find((p) => p.endedAt === null && atMs < Date.parse(p.endsAt));

/** Total length of the pauses that are over at `atMs`; a running one is not counted yet. */
const pausedMs = (s: WorkSession, atMs: number) =>
  (s.pauses ?? [])
    .filter((p) => p !== runningPause(s, atMs))
    .reduce((sum, p) => sum + Date.parse(p.endedAt ?? p.endsAt) - Date.parse(p.startedAt), 0);

/** Port: the Drizzle store replaces the in-memory one without touching the logic below. */
export interface SessionStore {
  add(session: WorkSession): void;
  get(userId: string, id: string): WorkSession | undefined;
  activeForTask(userId: string, taskId: string): WorkSession | undefined;
  all(): WorkSession[];
}

export function createMemorySessionStore(): SessionStore {
  const sessions = new Map<string, WorkSession>();
  return {
    add: (s) => void sessions.set(s.id, s),
    get: (userId, id) => {
      const s = sessions.get(id);
      return s && s.userId === userId ? s : undefined;
    },
    activeForTask: (userId, taskId) =>
      [...sessions.values()].find(
        (s) => s.userId === userId && s.taskId === taskId && s.endedAt === null,
      ),
    all: () => [...sessions.values()],
  };
}

export interface SessionDeps {
  plan: PlanDeps;
  sessions: SessionStore;
}

export interface SessionView {
  id: string;
  taskId: string;
  startedAt: string;
  durationMinutes: number;
  endedAt: string | null;
  plannedEndAt: string;
  remainingSeconds: number;
  phase: "work" | "break" | "done";
  /** True during a user pause and the break after a completed pomodoro; this is never a fault. */
  monitoringPaused: boolean;
  pause: { startedAt: string; endsAt: string } | null;
  break: {
    kind: BreakKind;
    startedAt: string;
    endsAt: string;
    remainingSeconds: number;
  } | null;
  /** 1-based place of this pomodoro in its block, and how many the block holds. */
  pomodoroIndex: number;
  pomodoroCount: number;
  stopReason: ReasonKind | null;
  /** Present when an early end is not "finished early": a forced carry, or a bare stop (#1813). */
  endedByCarryOver?: boolean;
  /** Server time of this response; clients use it to correct their own clock offset. */
  serverNow: string;
}

/** The planned end as known at `atMs`: it moves later by every pause that is over by then. */
const plannedEndMs = (s: WorkSession, atMs: number) =>
  Date.parse(s.startedAt) + s.durationMinutes * MINUTE_MS + pausedMs(s, atMs);

export const completedNaturally = (s: WorkSession) =>
  s.endedAt !== null && Date.parse(s.endedAt) >= plannedEndMs(s, Date.parse(s.endedAt));

/** When the session ended, or is planned to end as known at `atMs`. */
export const sessionEndMs = (s: WorkSession, atMs: number) =>
  s.endedAt !== null ? Date.parse(s.endedAt) : plannedEndMs(s, atMs);

/** Length of an ended session without its pauses. */
export const workedMs = (s: WorkSession) => {
  const end = Date.parse(s.endedAt ?? s.startedAt);
  return end - Date.parse(s.startedAt) - pausedMs(s, end);
};

/** Derives the remaining time from the stored start and duration at `now`. */
export function viewSession(s: WorkSession, now: Date): SessionView {
  const pause = s.endedAt === null ? runningPause(s, now.getTime()) : undefined;
  const breakStartMs = plannedEndMs(s, now.getTime());
  /** A running pause freezes the clock at its start. */
  const clockMs = pause ? Date.parse(pause.startedAt) : now.getTime();
  const breakEndMs = breakStartMs + s.pomodoroBreak.minutes * MINUTE_MS;
  const reached = clockMs >= breakStartMs;
  const stoppedEarly = s.endedAt !== null && !completedNaturally(s);
  const hasBreak = reached && !stoppedEarly && !s.breakLeftAt;
  const onBreak = hasBreak && now.getTime() < breakEndMs;
  return {
    phase: onBreak ? "break" : reached || stoppedEarly ? "done" : "work",
    monitoringPaused: onBreak || pause !== undefined,
    pause: pause ? { startedAt: pause.startedAt, endsAt: pause.endsAt } : null,
    break: hasBreak
      ? {
          kind: s.pomodoroBreak.kind,
          startedAt: new Date(breakStartMs).toISOString(),
          endsAt: new Date(breakEndMs).toISOString(),
          remainingSeconds: Math.max(0, Math.ceil((breakEndMs - now.getTime()) / 1000)),
        }
      : null,
    id: s.id,
    taskId: s.taskId,
    startedAt: s.startedAt,
    durationMinutes: s.durationMinutes,
    endedAt: s.endedAt,
    plannedEndAt: new Date(breakStartMs).toISOString(),
    serverNow: now.toISOString(),
    pomodoroIndex: s.pomodoroIndex ?? 1,
    pomodoroCount: s.pomodoroCount ?? 1,
    stopReason: s.stopReason ?? null,
    ...(s.endedByCarryOver || s.stoppedTaskOpen ? { endedByCarryOver: true } : {}),
    remainingSeconds: s.endedAt ? 0 : Math.max(0, Math.ceil((breakStartMs - clockMs) / 1000)),
  };
}

function envelope(
  deps: PlanDeps,
  id: string,
  type: string,
  userId: string,
  payload: unknown,
): EventEnvelope {
  return {
    id,
    type,
    occurredAt: deps.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  } as EventEnvelope;
}

export type StartSessionResult =
  | { ok: true; session: WorkSession }
  | { ok: false; error: "not_in_plan" | "invalid_state" | "already_active" };

/** Starts a session on a task; a still `planned` task is started first (`task.started`). */
export async function startSession(
  deps: SessionDeps,
  userId: string,
  taskId: string,
  durationMinutes: number,
  pomodoro: Pick<PomodoroSettings, "workMinutes" | "shortMinutes" | "longMinutes" | "longEvery">,
): Promise<StartSessionResult> {
  const task = deps.plan.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  // The break shows from the planned end, so a start may come before the session job (#1799).
  const open = deps.sessions.activeForTask(userId, taskId);
  if (open && endIfDue(open, deps.plan.now().getTime())) await announceEnd(deps, open);
  // Checked after the await above, so two starts at once cannot both pass.
  if (deps.sessions.activeForTask(userId, taskId)) return { ok: false, error: "already_active" };
  if (task.state === "planned") {
    const started = await startTask(deps.plan, userId, taskId);
    if (!started.ok) return { ok: false, error: "invalid_state" };
  } else if (task.state !== "in_progress") {
    return { ok: false, error: "invalid_state" };
  }
  const completed = deps.sessions
    .all()
    .filter((o) => o.userId === userId && o.taskId === taskId && completedNaturally(o)).length;
  const session: WorkSession = {
    id: randomUUID(),
    userId,
    taskId,
    startedAt: deps.plan.now().toISOString(),
    durationMinutes,
    endedAt: null,
    endAnnounced: false,
    pomodoroBreak: planBreak(completed + 1, pomodoro),
    pomodoroIndex: completed + 1,
    pomodoroCount: Math.max(
      completed + 1,
      pomodoroCount(task.estimatedMinutes, pomodoro.workMinutes),
    ),
  };
  deps.sessions.add(session);
  await deps.plan.publish(
    envelope(deps.plan, `session-started-${session.id}`, "session.started", userId, {
      sessionId: session.id,
      taskId,
      startedAt: session.startedAt,
      monitoringProfile: task.monitoringProfile,
    }),
  );
  return { ok: true, session };
}

/** Ends an open session whose planned end is at or before `atMs`; true when it did. */
function endIfDue(s: WorkSession, atMs: number): boolean {
  if (s.endedAt !== null || runningPause(s, atMs) || plannedEndMs(s, atMs) > atMs) return false;
  s.endedAt = new Date(plannedEndMs(s, atMs)).toISOString();
  return true;
}

async function announceEnd(deps: SessionDeps, s: WorkSession): Promise<boolean> {
  if (s.endAnnounced || s.endedAt === null) return false;
  s.endAnnounced = true;
  try {
    await deps.plan.publish(
      envelope(deps.plan, `session-ended-${s.id}`, "session.ended", s.userId, {
        sessionId: s.id,
        taskId: s.taskId,
        endedAt: s.endedAt,
      }),
    );
    return true;
  } catch (err) {
    s.endAnnounced = false;
    throw err;
  }
}

/**
 * The user stops early, or leaves the break that follows a completed pomodoro. The end is the
 * server time, not a client-supplied one. `byCarryOver` marks an end the user did not ask for.
 */
export async function stopSession(
  deps: SessionDeps,
  userId: string,
  id: string,
  reason?: ReasonKind,
  byCarryOver = false,
): Promise<{ ok: true; session: WorkSession } | { ok: false; error: "not_found" }> {
  const s = deps.sessions.get(userId, id);
  if (!s) return { ok: false, error: "not_found" };
  const now = deps.plan.now();
  if (viewSession(s, now).phase === "break") {
    s.breakLeftAt = now.toISOString();
    if (reason) s.stopReason = reason;
  }
  if (s.endedAt === null) {
    const nowMs = now.getTime();
    const pause = runningPause(s, nowMs);
    if (pause) pause.endedAt = new Date(nowMs).toISOString();
    s.endedAt = new Date(Math.min(nowMs, plannedEndMs(s, nowMs))).toISOString();
    if (reason) s.stopReason = reason;
    const early = nowMs < plannedEndMs(s, nowMs);
    if (byCarryOver && early) s.endedByCarryOver = true;
    // "Finished early" completes the task before it stops the session, so a done task is not marked.
    const taskOpen = deps.plan.store.getTask(userId, s.taskId)?.state !== "done";
    if (!reason && early && taskOpen) s.stoppedTaskOpen = true;
  }
  await announceEnd(deps, s);
  return { ok: true, session: s };
}

/**
 * Idempotent job: ends every session whose planned end is at or before `now` and announces
 * `session.ended` once. `now` is a parameter; this code never reads the system clock.
 */
export async function runSessionJob(
  deps: SessionDeps,
  now: Date,
): Promise<{ ended: string[]; failed: string[] }> {
  const result = { ended: [] as string[], failed: [] as string[] };
  for (const s of deps.sessions.all()) {
    endIfDue(s, now.getTime());
    if (s.endedAt === null || s.endAnnounced) continue;
    try {
      if (await announceEnd(deps, s)) result.ended.push(s.id);
    } catch {
      result.failed.push(s.id);
    }
  }
  return result;
}

export interface PauseLimits {
  /** `monitor.breaks_per_day` */
  perDay: number;
  /** `monitor.break_max_minutes` */
  maxMinutes: number;
  /** The user's calendar day of an instant; the quota counts per such day. */
  dayOf(at: Date): string;
}

export type PauseResult =
  | { ok: true; session: WorkSession }
  | {
      ok: false;
      error:
        | "not_found"
        | "invalid_state"
        | "break.already_running"
        | "break.quota_exceeded"
        | "break.not_running";
    };

/**
 * Stops the work clock. Only while the work time runs, and at most `perDay` times a day across
 * the user's sessions. The pause is stored before its event and removed if publishing fails.
 */
export async function pauseSession(
  deps: SessionDeps,
  userId: string,
  id: string,
  limits: PauseLimits,
): Promise<PauseResult> {
  const s = deps.sessions.get(userId, id);
  if (!s) return { ok: false, error: "not_found" };
  const now = deps.plan.now();
  const nowMs = now.getTime();
  if (s.endedAt !== null) return { ok: false, error: "invalid_state" };
  if (runningPause(s, nowMs)) return { ok: false, error: "break.already_running" };
  if (plannedEndMs(s, nowMs) <= nowMs) return { ok: false, error: "invalid_state" };
  const today = limits.dayOf(now);
  const used = deps.sessions
    .all()
    .filter((o) => o.userId === userId)
    .flatMap((o) => o.pauses ?? [])
    .filter((p) => limits.dayOf(new Date(p.startedAt)) === today).length;
  if (used >= limits.perDay) return { ok: false, error: "break.quota_exceeded" };
  const pause: SessionPause = {
    startedAt: now.toISOString(),
    endedAt: null,
    endsAt: new Date(
      nowMs + Math.min(limits.maxMinutes, MAX_BREAK_MINUTES) * MINUTE_MS,
    ).toISOString(),
  };
  // A pause that ran out is closed at its longest length, so only one is ever open.
  for (const p of s.pauses ?? []) p.endedAt ??= p.endsAt;
  const pauses = (s.pauses ??= []);
  pauses.push(pause);
  try {
    await deps.plan.publish(
      envelope(deps.plan, `session-paused-${s.id}-${pauses.length}`, "session.paused", userId, {
        sessionId: s.id,
        taskId: s.taskId,
        pausedAt: pause.startedAt,
        resumeBy: pause.endsAt,
      }),
    );
  } catch (err) {
    pauses.splice(pauses.indexOf(pause), 1);
    throw err;
  }
  return { ok: true, session: s };
}

/** Restarts the clock; a resume after the longest length credits only that length. */
export async function resumeSession(
  deps: SessionDeps,
  userId: string,
  id: string,
): Promise<PauseResult> {
  const s = deps.sessions.get(userId, id);
  if (!s) return { ok: false, error: "not_found" };
  const pause = s.endedAt === null ? s.pauses?.find((p) => p.endedAt === null) : undefined;
  if (!pause) return { ok: false, error: "break.not_running" };
  const resumedMs = Math.min(deps.plan.now().getTime(), Date.parse(pause.endsAt));
  const resumedAt = new Date(resumedMs).toISOString();
  pause.endedAt = resumedAt;
  try {
    await deps.plan.publish(
      envelope(
        deps.plan,
        `session-resumed-${s.id}-${s.pauses!.indexOf(pause) + 1}`,
        "session.resumed",
        userId,
        { sessionId: s.id, taskId: s.taskId, resumedAt },
      ),
    );
  } catch (err) {
    pause.endedAt = null;
    throw err;
  }
  return { ok: true, session: s };
}

export type FinishEarlyResult =
  | { ok: true; task: PlanTask; session: WorkSession | null }
  | { ok: false; error: "not_in_plan" | "invalid_state" | "subtasks_open" };

/**
 * "Finished early": the running block ends now. The session (if any) ends at the server time,
 * `task.ended` is emitted once and the rest of the time is free. No fault arises.
 */
export async function finishEarly(
  deps: SessionDeps,
  userId: string,
  taskId: string,
): Promise<FinishEarlyResult> {
  const task = deps.plan.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  if (task.state !== "in_progress") return { ok: false, error: "invalid_state" };
  const done = await completeTask(deps.plan, userId, taskId);
  if (!done.ok) return done;
  const active = deps.sessions.activeForTask(userId, taskId);
  const stopped = active ? await stopSession(deps, userId, active.id) : null;
  return { ok: true, task: done.task, session: stopped?.ok ? stopped.session : null };
}
