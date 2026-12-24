import { randomUUID } from "node:crypto";
import type { EventEnvelope, WeekPlannedItem } from "@my-wife/contracts";
import { todayOf } from "./carry-over";
import { zoneSetting } from "./review";

export type WeekState = "draft" | "planned" | "active" | "reviewing" | "closed";
export type TaskPriority = "high" | "normal" | "low";
export type TaskState = "planned" | "in_progress" | "done" | "skipped" | "carried" | "cancelled";

export interface PlanTask {
  id: string;
  userId: string;
  title: string;
  day: string;
  window: { start: string; end: string } | null;
  estimatedMinutes: number;
  energyLevel: "low" | "medium" | "high" | null;
  definitionOfDone: string | null;
  monitoringProfile: "none" | "checklist_only" | "camera" | "offline_checkin";
  kind: "desk" | "offline" | "money";
  state: TaskState;
  carriedCount: number;
  /** Demoted by the `lower_priority` carry-over rule; stops at `low`. */
  priority: TaskPriority;
  /** Open `ask.carry_over` question; the task stays on its day until it is answered or expires. */
  pendingAsk: { questionId: string; expiresAt: string } | null;
  parentRecurrenceId: string | null;
  /** Marked done after it was given up as missed; internal, never sent to clients. */
  completedLate?: boolean;
}

export interface PlanSubtask {
  id: string;
  userId: string;
  taskId: string;
  title: string;
  done: boolean;
}

/** Chat check-in of an offline task; informational only, never a fault. */
export interface TaskCheckIn {
  id: string;
  userId: string;
  taskId: string;
  phase: "start" | "end";
  at: string;
  informational: true;
}

export interface PlanWeek {
  id: string;
  userId: string;
  firstDay: string;
  state: WeekState;
  /** Claimed before `week.closed` is published and released on failure, so it is sent once. */
  closedAnnounced: boolean;
  /** Claimed before `review.ready` is published and released on failure. */
  reviewAnnounced: boolean;
}

/** Port: the Drizzle store replaces the in-memory one without touching the logic below. */
export interface PlanStore {
  addTask(task: PlanTask): void;
  getTask(userId: string, taskId: string): PlanTask | undefined;
  tasksOn(userId: string, day: string): PlanTask[];
  allTasks(): PlanTask[];
  addSubtask(subtask: PlanSubtask): void;
  getSubtask(userId: string, subtaskId: string): PlanSubtask | undefined;
  subtasksOf(userId: string, taskId: string): PlanSubtask[];
  addCheckIn(checkIn: TaskCheckIn): void;
  checkInsOf(userId: string, taskId: string): TaskCheckIn[];
  addWeek(week: PlanWeek): void;
  getWeek(userId: string, weekId: string): PlanWeek | undefined;
  latestWeek(userId: string): PlanWeek | undefined;
  allWeeks(): PlanWeek[];
}

export function createMemoryPlanStore(): PlanStore {
  const tasks = new Map<string, PlanTask>();
  const weeks = new Map<string, PlanWeek>();
  const subtasks = new Map<string, PlanSubtask>();
  const checkIns: TaskCheckIn[] = [];
  return {
    addCheckIn: (c) => void checkIns.push(c),
    checkInsOf: (userId, taskId) =>
      checkIns.filter((c) => c.userId === userId && c.taskId === taskId),
    addSubtask: (s) => void subtasks.set(s.id, s),
    getSubtask: (userId, id) => {
      const s = subtasks.get(id);
      return s && s.userId === userId ? s : undefined;
    },
    subtasksOf: (userId, taskId) =>
      [...subtasks.values()].filter((s) => s.userId === userId && s.taskId === taskId),
    addTask: (t) => void tasks.set(t.id, t),
    getTask: (userId, id) => {
      const t = tasks.get(id);
      return t && t.userId === userId ? t : undefined;
    },
    tasksOn: (userId, day) =>
      [...tasks.values()].filter((t) => t.userId === userId && t.day === day),
    allTasks: () => [...tasks.values()],
    addWeek: (w) => void weeks.set(w.id, w),
    getWeek: (userId, id) => {
      const w = weeks.get(id);
      return w && w.userId === userId ? w : undefined;
    },
    latestWeek: (userId) =>
      [...weeks.values()]
        .filter((w) => w.userId === userId)
        .sort((a, b) => b.firstDay.localeCompare(a.firstDay))[0],
    allWeeks: () => [...weeks.values()],
  };
}

export type Publish = (event: EventEnvelope) => void | Promise<void>;
export interface PlanDeps {
  store: PlanStore;
  publish: Publish;
  now: () => Date;
  /** First days of the cycles `budget` announced for the user (`cycle.opened`). */
  cycleFirstDays?: (userId: string) => string[];
  /** The user's IANA time zone; the setting default applies without it. */
  zoneOf?: (userId: string) => Promise<string>;
  /** A leave was granted for the task, so it was not missed. */
  onLeave?: (userId: string, taskId: string) => boolean;
}

/** The user's local date now. */
async function localToday(deps: PlanDeps, userId: string): Promise<string> {
  return todayOf(deps.now(), zoneSetting(await deps.zoneOf?.(userId)));
}

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

const startOfDay = (isoDay: string) => Date.parse(`${isoDay}T00:00:00Z`);

/**
 * Budget and schedule share the week boundary: a week of a known cycle starts on the cycle first
 * day plus whole weeks. `none` means no cycle starts on or before the day (nothing to share yet).
 */
export type CycleWeek =
  { kind: "none" } | { kind: "misaligned" } | { kind: "index"; index: number };

export function cycleWeekOf(cycleFirstDays: string[], firstDay: string): CycleWeek {
  const day = startOfDay(firstDay);
  const cycle = cycleFirstDays
    .filter((d) => startOfDay(d) <= day)
    .sort()
    .at(-1);
  if (!cycle) return { kind: "none" };
  const days = Math.round((day - startOfDay(cycle)) / DAY_MS);
  return days % WEEK_DAYS === 0
    ? { kind: "index", index: days / WEEK_DAYS + 1 }
    : { kind: "misaligned" };
}

export function envelope(
  deps: PlanDeps,
  id: string,
  type: string,
  userId: string,
  payload: unknown,
) {
  return {
    id,
    type,
    occurredAt: deps.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  } as EventEnvelope;
}

export type TaskResult =
  | { ok: true; task: PlanTask }
  | { ok: false; error: "not_in_plan" | "invalid_state" | "subtasks_open" };

/** Left unstarted past its window on an earlier day. A task without a window is never missed. */
const missedEarlier = (task: PlanTask, today: string) => task.window !== null && task.day < today;

/**
 * Start: only a task of this user that is still `planned` can be started. The state is claimed
 * before the publish so concurrent calls emit once; a failed publish rolls the claim back.
 * A task left unstarted on an earlier local day was missed and cannot be started any more.
 */
export async function startTask(
  deps: PlanDeps,
  userId: string,
  taskId: string,
): Promise<TaskResult> {
  // Read the day first: nothing may be awaited between the state check and the claim.
  const today = await localToday(deps, userId);
  const task = deps.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  if (task.state !== "planned" || missedEarlier(task, today))
    return { ok: false, error: "invalid_state" };
  task.state = "in_progress";
  try {
    await publishStarted(deps, task);
  } catch (err) {
    task.state = "planned";
    throw err;
  }
  return { ok: true, task };
}

async function publishStarted(deps: PlanDeps, task: PlanTask) {
  const startedAt = deps.now().toISOString();
  await deps.publish(
    envelope(deps, `task-started-${task.id}-${task.carriedCount}`, "task.started", task.userId, {
      taskId: task.id,
      startedAt,
    }),
  );
}

/**
 * Tick done. A task ticked while still `planned` passes through `in_progress`. No chat message.
 * A missed task (left unstarted or given up) can be ticked late on its own local day only; a
 * recorded fault stays, as nothing here touches the ledger.
 */
export async function completeTask(
  deps: PlanDeps,
  userId: string,
  taskId: string,
): Promise<TaskResult> {
  const today = await localToday(deps, userId);
  const task = deps.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  const from = task.state;
  const allowed =
    from === "in_progress" ||
    (from === "planned" && !missedEarlier(task, today)) ||
    (from === "skipped" && task.day === today && !deps.onLeave?.(userId, taskId));
  if (!allowed) return { ok: false, error: "invalid_state" };
  // The parent can be completed only when every sub-task is done.
  if (deps.store.subtasksOf(userId, taskId).some((s) => !s.done))
    return { ok: false, error: "subtasks_open" };
  task.state = "done";
  if (from === "skipped") task.completedLate = true;
  try {
    if (from !== "in_progress") await publishStarted(deps, task);
    const endedAt = deps.now().toISOString();
    await deps.publish(
      envelope(deps, `task-ended-${task.id}`, "task.ended", userId, { taskId, endedAt }),
    );
  } catch (err) {
    task.state = from;
    delete task.completedLate;
    throw err;
  }
  return { ok: true, task };
}

export type CheckInResult =
  | { ok: true; task: PlanTask; checkIn: TaskCheckIn }
  | { ok: false; error: "not_in_plan" | "not_offline" | "invalid_state" | "subtasks_open" };

/**
 * Chat check-in of an offline task. Start moves the task to `in_progress`, end completes it,
 * both through the normal transitions. It never opens a monitoring session and has no fault
 * path: the record is informational only (Q-0004).
 */
export async function checkInOfflineTask(
  deps: PlanDeps,
  userId: string,
  taskId: string,
  phase: "start" | "end",
): Promise<CheckInResult> {
  const task = deps.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  if (task.kind !== "offline") return { ok: false, error: "not_offline" };
  if (phase === "start" && task.state !== "planned") return { ok: false, error: "invalid_state" };
  if (phase === "end" && task.state !== "in_progress") return { ok: false, error: "invalid_state" };
  const res =
    phase === "start"
      ? await startTask(deps, userId, taskId)
      : await completeTask(deps, userId, taskId);
  if (!res.ok) return res;
  const checkIn: TaskCheckIn = {
    id: randomUUID(),
    userId,
    taskId,
    phase,
    at: deps.now().toISOString(),
    informational: true,
  };
  deps.store.addCheckIn(checkIn);
  return { ok: true, task: res.task, checkIn };
}

export function createWeek(
  deps: PlanDeps,
  userId: string,
  firstDay: string,
): PlanWeek | { error: "not_aligned" } {
  if (cycleWeekOf(deps.cycleFirstDays?.(userId) ?? [], firstDay).kind === "misaligned") {
    return { error: "not_aligned" };
  }
  const week: PlanWeek = {
    id: randomUUID(),
    userId,
    firstDay,
    state: "draft",
    closedAnnounced: false,
    reviewAnnounced: false,
  };
  deps.store.addWeek(week);
  return week;
}

export type ApproveResult =
  | { ok: true; week: PlanWeek }
  | { ok: false; error: "not_found" | "not_draft" | "already_approved" };

export async function approveWeek(
  deps: PlanDeps,
  userId: string,
  weekId: string,
  plannedItems?: WeekPlannedItem[],
): Promise<ApproveResult> {
  const week = deps.store.getWeek(userId, weekId);
  if (!week) return { ok: false, error: "not_found" };
  if (week.state !== "draft") return { ok: false, error: "not_draft" };
  // Faults are charged per approved week, so one first day is approved once. Checked and claimed
  // with nothing awaited between, so two approvals cannot both pass.
  const taken = deps.store
    .allWeeks()
    .some((w) => w.userId === userId && w.firstDay === week.firstDay && w.state !== "draft");
  if (taken) return { ok: false, error: "already_approved" };
  week.state = "planned";
  try {
    await deps.publish(
      envelope(deps, `week-planned-${week.id}`, "week.planned", userId, {
        weekId: week.id,
        firstDay: week.firstDay,
        ...(plannedItems && plannedItems.length > 0 ? { plannedItems } : {}),
      }),
    );
  } catch (err) {
    week.state = "draft";
    throw err;
  }
  return { ok: true, week };
}

/**
 * Idempotent boundary job. Moves weeks along planned -> active -> reviewing and announces
 * `week.closed` once per week; a failed publish keeps the week unannounced for the next run.
 */
export async function runWeekBoundary(
  deps: PlanDeps,
): Promise<{ closed: string[]; failed: string[] }> {
  const nowMs = deps.now().getTime();
  const result = { closed: [] as string[], failed: [] as string[] };
  const indexOf = (week: PlanWeek) => {
    const w = cycleWeekOf(deps.cycleFirstDays?.(week.userId) ?? [], week.firstDay);
    return w.kind === "index" ? w.index : null;
  };
  for (const week of deps.store.allWeeks()) {
    const first = startOfDay(week.firstDay);
    if (week.state === "planned" && nowMs >= first) week.state = "active";
    if (week.state === "active" && nowMs >= first + WEEK_DAYS * DAY_MS) week.state = "reviewing";
    if (week.state !== "reviewing" || week.closedAnnounced) continue;
    // Claim before publishing so an overlapping run skips this week; roll back on failure.
    week.closedAnnounced = true;
    try {
      await deps.publish(
        envelope(deps, `week-closed-${week.id}`, "week.closed", week.userId, {
          weekId: week.id,
          firstDay: week.firstDay,
          weekIndexInCycle: indexOf(week),
        }),
      );
      result.closed.push(week.id);
    } catch {
      week.closedAnnounced = false;
      result.failed.push(week.id);
    }
  }
  return result;
}
