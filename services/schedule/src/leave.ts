import { randomUUID } from "node:crypto";
import { SETTINGS } from "@my-wife/contracts";
import { zonedInstant, zoneSetting } from "./review";
import type { PlanDeps } from "./plan";
import { addDays } from "./week-plan";

/** A granted leave: a hard fact stored with its time. It removes one occurrence of a block. */
export interface LeaveRecord {
  id: string;
  userId: string;
  taskId: string;
  /** Local date of the block, used to count the allowance per week. */
  day: string;
  reason: string;
  monitored: boolean;
  /** UTC ISO time the request was granted (server time). */
  requestedAt: string;
}

export interface LeaveStore {
  add(record: LeaveRecord): void;
  all(userId: string): LeaveRecord[];
}

export function createMemoryLeaveStore(): LeaveStore {
  const records: LeaveRecord[] = [];
  return {
    add: (r) => void records.push(r),
    all: (userId) => records.filter((r) => r.userId === userId),
  };
}

export interface LeaveDeps {
  plan: PlanDeps;
  leaves: LeaveStore;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
}

export type LeaveResult =
  | { ok: true; leave: LeaveRecord }
  | { ok: false; error: "not_in_plan" | "reason_required" | "already_started" }
  /** `limit` is the user's `schedule.leave_per_week`, so the client can fill the message. */
  | { ok: false; error: "limit_reached"; limit: number };

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** First day of the week that holds `day`, for the user's `calendar.week_start_day`. */
export function weekStartOf(day: string, startDay: unknown): string {
  const def = SETTINGS["calendar.week_start_day"].default as string;
  const idx = WEEKDAYS.indexOf(typeof startDay === "string" ? startDay : def);
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow - (idx < 0 ? 1 : idx) + 7) % 7));
}

export function leavePerWeek(raw: Record<string, unknown>): number {
  const v = raw["schedule.leave_per_week"];
  return typeof v === "number" && Number.isInteger(v) && v >= 0
    ? v
    : (SETTINGS["schedule.leave_per_week"].default as number);
}

/** UTC start of a block: its window start, or the start of its local day without a window. */
function blockStartMs(day: string, window: { start: string } | null, zone: string): number {
  const [y, mo, d] = day.split("-").map(Number);
  const [h, m] = window ? window.start.split(":").map(Number) : [0, 0];
  return zonedInstant(y!, mo!, d!, h!, m!, zone);
}

/**
 * Leave is allowed only before the block starts. Leave on a monitored block counts against
 * `schedule.leave_per_week` in the block's week; time comes from `deps.plan.now`.
 */
export async function requestLeave(
  deps: LeaveDeps,
  userId: string,
  taskId: string,
  reason: string,
): Promise<LeaveResult> {
  const task = deps.plan.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  const why = reason.trim();
  if (!why) return { ok: false, error: "reason_required" };
  const raw = await deps.readSettings(userId);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const now = deps.plan.now();
  if (task.state !== "planned" || now.getTime() >= blockStartMs(task.day, task.window, zone))
    return { ok: false, error: "already_started" };
  const monitored = task.monitoringProfile !== "none";
  if (monitored) {
    const week = weekStartOf(task.day, raw["calendar.week_start_day"]);
    const used = deps.leaves
      .all(userId)
      .filter((l) => l.monitored && weekStartOf(l.day, raw["calendar.week_start_day"]) === week);
    const limit = leavePerWeek(raw);
    if (used.length >= limit) return { ok: false, error: "limit_reached", limit };
  }
  task.state = "skipped";
  const leave: LeaveRecord = {
    id: randomUUID(),
    userId,
    taskId,
    day: task.day,
    reason: why,
    monitored,
    requestedAt: now.toISOString(),
  };
  deps.leaves.add(leave);
  return { ok: true, leave };
}
