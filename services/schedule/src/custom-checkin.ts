/**
 * The routines the user added, at `commit` on the button method (spec 22 section 1, #1723). Such
 * a routine has no window: it is due at its time, and the deadline is that time plus the grace.
 * It is reminded with a check-in button, and only an occurrence that was asked about can be
 * missed, so nothing is raised for days that passed unasked.
 */
import { lateFromMs } from "./checkin-lateness";
import { askCheckin, clockTime } from "./meal-checkin";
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

/** Marks an occurrence the user was asked about; a moved time is a new occurrence. */
export const askedId = (userId: string, { def, date }: CustomOccurrence): string =>
  `routine-commit-open-${userId}-${def.id}-${date}-${def.time}`;

/**
 * Sends the question from the routine time, less its lead, until the deadline. A day committed
 * only after the routine time asks nothing. `now` is a parameter.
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
      deps.store.markReminded(userId, askedId(userId, occurrence));
    }
  }
}
