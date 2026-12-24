/**
 * The routines the user added, at `commit` on the button method (spec 22 section 1, #1723). Such
 * a routine has no window: it is due at its time, and the deadline is that time plus the grace.
 * It is reminded with a check-in button, and only a question that could reach the user can be
 * missed, by the deadline it named.
 */
import { SETTINGS } from "@my-wife/contracts";
import { lateFromMs } from "./checkin-lateness";
import { askCheckin, clockTime } from "./meal-checkin";
import { questionDeadline } from "./quiet-deadline";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { committedAfter, resolveCommitSettings } from "./routine-commit";
import { effectiveDef, isDeleted, type RoutineDef } from "./routine-defs";
import { effectiveLevel, type RoutineDeps } from "./routines";

const MINUTE_MS = 60_000;

/** One local day of a user's routine, by what was in force that day. */
export interface CustomOccurrence {
  def: RoutineDef;
  date: string;
  /** UTC instant of the routine time, from which the grace counts. */
  dueMs: number;
}

/** The local date `offset` days from that of `at`. */
export function dateAround(at: Date, raw: Record<string, unknown>, offset: number): string {
  const p = zoneParts(at.getTime(), zoneSetting(raw["calendar.time_zone"]));
  return new Date(Date.UTC(p.y, p.mo - 1, p.d + offset)).toISOString().slice(0, 10);
}

/** Undefined when the routine was deleted by then. */
export function customOccurrence(
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
): CustomOccurrence | undefined {
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const inForce = effectiveDef(def, zonedInstant(y, mo, d, 0, 0, zone));
  const [h, m] = inForce.time.split(":").map(Number) as [number, number];
  const dueMs = zonedInstant(y, mo, d, h, m, zone);
  return isDeleted(def, new Date(dueMs)) ? undefined : { def: inForce, date, dueMs };
}

export const customRoutine = (
  deps: RoutineDeps,
  userId: string,
  routineId: string,
): RoutineDef | undefined => deps.customRoutines?.(userId).find((d) => d.id === routineId);

/**
 * False when the question is asked in quiet hours that do not end before the deadline: `notify`
 * holds it until they end (spec 31 section 1) and drops it once expired.
 */
function reachesChat(raw: Record<string, unknown>, askedAt: Date, deadlineMs: number): boolean {
  const quiet = SETTINGS["notify.quiet_hours"].schema.safeParse(raw["notify.quiet_hours"]);
  const seenAt = questionDeadline(
    askedAt,
    0,
    quiet.success ? quiet.data : SETTINGS["notify.quiet_hours"].default,
    zoneSetting(raw["calendar.time_zone"]),
  ).getTime();
  return seenAt === askedAt.getTime() || seenAt < deadlineMs;
}

/**
 * Sends one question per routine and day, from the routine time less its lead until the deadline,
 * and keeps what it said. A day committed only after the routine time asks nothing. `now` is a
 * parameter.
 */
export async function runCustomCheckinsForUser(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  now: Date,
): Promise<void> {
  const nowMs = now.getTime();
  for (const def of deps.customRoutines?.(userId) ?? []) {
    // The lead or the grace can carry a question across midnight.
    for (const offset of [-1, 0, 1]) {
      const occurrence = customOccurrence(def, raw, dateAround(now, raw, offset));
      if (!occurrence) continue;
      const { date, dueMs } = occurrence;
      if (deps.store.getAsked(userId, def.id, date)) continue;
      const c = resolveCommitSettings(raw, def.id, dueMs);
      if (c.method !== "button") continue;
      if (effectiveLevel(deps.store, userId, def, now) !== "commit") continue;
      if (nowMs < dueMs - def.leadMinutes * MINUTE_MS) continue;
      if (nowMs >= lateFromMs(dueMs, c.graceMinutes)) continue;
      if (committedAfter(raw, def.id, dueMs)) continue;
      if (deps.store.getCheckin(userId, def.id, date)) continue;
      await askCheckin(deps, userId, raw, {
        routineId: def.id,
        date,
        dueMs,
        graceMinutes: c.graceMinutes,
        buttonLabelKey: "routine.done_button",
        params: {
          messageKey: "routine.checkin.custom",
          name: def.name ?? "",
          time: clockTime(dueMs, zoneSetting(raw["calendar.time_zone"])),
        },
      });
      deps.store.putAsked(userId, def.id, date, {
        dueMs,
        graceMinutes: c.graceMinutes,
        reachable: reachesChat(raw, now, dueMs + c.graceMinutes * MINUTE_MS),
      });
    }
  }
}

/**
 * The day a check-in without a named day belongs to: the one whose span, from the routine time
 * less its lead to the deadline, holds `at`, across midnight either way; else the day of `at`.
 */
export function checkinDate(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  def: RoutineDef,
  at: Date,
): string {
  const open = [-1, 0, 1]
    .map((offset) => dateAround(at, raw, offset))
    .filter((date) => {
      const asked = deps.store.getAsked(userId, def.id, date);
      const dueMs = asked?.dueMs ?? customOccurrence(def, raw, date)?.dueMs;
      if (dueMs === undefined) return false;
      const grace = asked?.graceMinutes ?? resolveCommitSettings(raw, def.id, dueMs).graceMinutes;
      return (
        at.getTime() >= dueMs - def.leadMinutes * MINUTE_MS &&
        at.getTime() < lateFromMs(dueMs, grace)
      );
    });
  return (
    open.find((date) => !deps.store.getCheckin(userId, def.id, date)) ??
    open[0] ??
    dateAround(at, raw, 0)
  );
}
