/**
 * Loosening a committed routine waits for the next week (spec 22 section 1, spec 00, #1733). The
 * routine keeps the values the user last chose; what was stricter before the edit is held beside
 * them until it lapses, so a tightening applies at once. Pure; the caller passes the time.
 */
import type { RoutineCheckinMethod } from "@my-wife/contracts";

/** The obligation of a committed routine that an edit can change. */
export interface Obligation {
  method: RoutineCheckinMethod;
  graceMinutes: number;
  faultWeight: number;
  /** Local `HH:MM`: the wake time, the bedtime or the start of the meal window. */
  time: string;
}

/** The stricter values that stay in force before `until` (ISO, UTC). */
export type HeldObligation = Partial<Obligation> & { until: string };

/**
 * The only method that yields a fault of its own for the routine: a photo for wake-up, web
 * activity for bedtime, the button for everything else. Any other method asks for less.
 */
export const strictMethod = (routineId: string): RoutineCheckinMethod =>
  routineId === "wake" ? "photo_challenge" : routineId === "sleep" ? "web_activity" : "button";

const DAY_MINUTES = 24 * 60;

/** Minutes on the axis of one obligation day; a bedtime after midnight is later than 23:00. */
function position(routineId: string, time: string): number {
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return routineId === "sleep" ? (minutes + DAY_MINUTES / 2) % DAY_MINUTES : minutes;
}

/** The hold that covers `atMs`, of holds ordered by their end: the first not yet lapsed then. */
export const heldAt = (
  holds: readonly HeldObligation[] | undefined,
  atMs: number,
): HeldObligation | undefined => holds?.find((h) => atMs < Date.parse(h.until));

/** The stricter of each value of `held` and `current`. */
export function stricter(
  routineId: string,
  held: Partial<Obligation> | undefined,
  current: Obligation,
): Obligation {
  if (!held) return current;
  const time = held.time ?? current.time;
  return {
    method: held.method ?? current.method,
    graceMinutes: Math.min(current.graceMinutes, held.graceMinutes ?? Infinity),
    faultWeight: Math.max(current.faultWeight, held.faultWeight ?? 0),
    time: position(routineId, time) < position(routineId, current.time) ? time : current.time,
  };
}

/**
 * What of `before`, the obligation in force until the edit, is stricter than the `next` choice of
 * the user and so has to be held. Undefined when the edit loosens nothing.
 */
export function heldAfterEdit(
  routineId: string,
  before: Obligation,
  next: Obligation,
  until: string,
): HeldObligation | undefined {
  const kept: Partial<Obligation> = {};
  const strict = strictMethod(routineId);
  if (before.method === strict && next.method !== strict) kept.method = strict;
  if (before.graceMinutes < next.graceMinutes) kept.graceMinutes = before.graceMinutes;
  if (before.faultWeight > next.faultWeight) kept.faultWeight = before.faultWeight;
  if (position(routineId, before.time) < position(routineId, next.time)) kept.time = before.time;
  return Object.keys(kept).length > 0 ? { ...kept, until } : undefined;
}
