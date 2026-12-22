import { SETTINGS } from "@my-wife/contracts";
import type { RoutineLevel } from "./routines";

export interface LatenessInput {
  level: RoutineLevel;
  graceMinutes: number;
  minutesLate: number;
}

export interface LatenessResult {
  /** `track` and `commit` keep the check-in for the weekly review. */
  recordCheckin: boolean;
  /** Only at `commit`, and only strictly after the grace period (spec 22 sections 1 and 3). */
  fault: boolean;
}

/** Pure lateness rule; the caller passes the minutes measured from hard timestamps. */
export function evaluateLateness(input: LatenessInput): LatenessResult {
  const recordCheckin = input.level === "track" || input.level === "commit";
  const fault = input.level === "commit" && input.minutesLate > input.graceMinutes;
  return { recordCheckin, fault };
}

const MINUTE_MS = 60_000;

/**
 * The first instant that is late for a commit deadline: lateness counts whole minutes, so the
 * whole minute after `dueMs` plus grace still counts as within the grace.
 */
export function lateFromMs(dueMs: number, graceMinutes: number): number {
  return dueMs + (graceMinutes + 1) * MINUTE_MS;
}

/** True once the whole minutes past `dueMs` exceed the grace. */
export function isPastGrace(dueMs: number, atMs: number, graceMinutes: number): boolean {
  return atMs >= lateFromMs(dueMs, graceMinutes);
}

/**
 * How long a wake check-in made before the deadline may still be on its way here: the call from
 * notify times out after 10 s. A transport allowance, not a business number (#1467).
 */
const DELIVERY_ALLOWANCE_MS = MINUTE_MS;

/**
 * True once a wake-up with no check-in can be judged as missed. The deadline itself and the
 * minutes late do not move; only the verdict waits for a check-in still in delivery.
 */
export function isDueForVerdict(dueMs: number, atMs: number, graceMinutes: number): boolean {
  return atMs >= lateFromMs(dueMs, graceMinutes) + DELIVERY_ALLOWANCE_MS;
}

/** `routine.wake_grace_minutes`; an invalid value falls back to the registry default. */
export function wakeGraceMinutes(raw: Record<string, unknown>): number {
  const v = raw["routine.wake_grace_minutes"];
  return typeof v === "number" && Number.isInteger(v) && v >= 0
    ? v
    : (SETTINGS["routine.wake_grace_minutes"].default as number);
}
