/**
 * The routines the user added (spec 22 section 1, #1723, #1747). Such a routine has no window: it
 * is due at its time, and the deadline is that time plus the grace. At `remind` it sends a
 * message; at `track` and `commit` it asks with a check-in button. Only a `commit` question that
 * could reach the user can be missed, by the deadline it named.
 */
import { lateFromMs } from "./checkin-lateness";
import { askCheckin, clockTime } from "./meal-checkin";
import { sendRoutineMessage } from "./routine-message";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { committedAfter, resolveCommitSettings } from "./routine-commit";
import { effectiveDef, isDeleted, type RoutineDef } from "./routine-defs";
import { effectiveLevel, type RoutineDeps, type RoutineLevel } from "./routines";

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
 * Sends the question or message of each routine and day, from the routine time less its lead until
 * the deadline. A day committed only after the routine time asks nothing. `now` is a parameter.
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
      const c = resolveCommitSettings(raw, def.id, dueMs);
      const level = effectiveLevel(deps.store, userId, def, now);
      if (level === "off") continue;
      if (nowMs < dueMs - def.leadMinutes * MINUTE_MS) continue;
      if (nowMs >= lateFromMs(dueMs, c.graceMinutes)) continue;
      if (deps.store.getCheckin(userId, def.id, date)) continue;
      const committed = level === "commit";
      if (committed && committedAfter(raw, def.id, dueMs)) continue;
      const params = {
        name: def.name ?? "",
        time: clockTime(dueMs, zoneSetting(raw["calendar.time_zone"])),
      };
      // A committed routine on a method that cannot be judged asks for nothing.
      if (level === "remind" || (committed && c.method !== "button")) {
        await remindCustom(deps, userId, def.id, date, dueMs, params, {
          level,
          graceMinutes: c.graceMinutes,
          raw,
        });
        continue;
      }
      await askCheckin(deps, userId, raw, {
        routineId: def.id,
        date,
        dueMs,
        graceMinutes: c.graceMinutes,
        askedAt: now,
        trackOnly: !committed,
        buttonLabelKey: "routine.done_button",
        params: { ...params, messageKey: "routine.checkin.custom" },
      });
    }
  }
}

/** The message of a user routine that asks for no check-in, once per day and time. */
async function remindCustom(
  deps: RoutineDeps,
  userId: string,
  routineId: string,
  date: string,
  dueMs: number,
  params: Record<string, string>,
  {
    level,
    graceMinutes,
    raw,
  }: { level: RoutineLevel; graceMinutes: number; raw: Record<string, unknown> },
): Promise<void> {
  await sendRoutineMessage(deps, userId, {
    routineId,
    date,
    dueMs,
    graceMinutes,
    belowCommit: level !== "commit",
    raw,
    payload: {
      routine: "custom",
      dueAt: new Date(dueMs).toISOString(),
      messageKey: "routine.reminder.custom",
      params,
    },
  });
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
