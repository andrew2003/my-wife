/**
 * A routine below `commit` moved after its question or message was sent (#1751): the day is judged
 * by the later time at once, and the jobs send again when it comes. A committed routine keeps the
 * deadline of its question, and a day already checked in stays as it is.
 */
import { customOccurrence, dateAround } from "./custom-checkin";
import { zoneSetting, zonedInstant } from "./review";
import { resolveCommitSettings } from "./routine-commit";
import { effectiveDef, type RoutineDef } from "./routine-defs";
import type { AskedCheckin, RoutineStore } from "./routines";

/** The times of the routine on one local day, as the jobs that send it see them. */
function timesOf(
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  at: Date,
): { dueMs: number; startMs?: number } | undefined {
  if (def.kind === "custom") return customOccurrence(def, raw, date);
  const window = effectiveDef(def, at.getTime()).window;
  if (!window) return undefined;
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const instant = (hhmm: string) =>
    zonedInstant(y, mo, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), zone);
  return { startMs: instant(window.from), dueMs: instant(window.to) };
}

/**
 * Updates the records of today, and of tomorrow when its question went out early, after the time
 * of `def` changed at `at`. Only a later time counts; going back restores what was sent.
 */
export function followMovedTime(
  store: RoutineStore,
  userId: string,
  def: RoutineDef,
  raw: Record<string, unknown>,
  at: Date,
): void {
  for (const offset of [0, 1]) {
    const date = dateAround(at, raw, offset);
    const record = store.getAsked(userId, def.id, date);
    if (!record?.trackOnly || store.getCheckin(userId, def.id, date)) continue;
    const times = timesOf(def, raw, date, at);
    if (!times) continue;
    const { sent: previous, ...current } = record;
    const sent: Omit<AskedCheckin, "sent"> = previous ?? current;
    if (times.dueMs > sent.dueMs) {
      store.putAsked(userId, def.id, date, {
        ...sent,
        dueMs: times.dueMs,
        ...(times.startMs === undefined ? {} : { startMs: times.startMs }),
        graceMinutes: resolveCommitSettings(raw, def.id, times.dueMs).graceMinutes,
        sent,
      });
    } else if (previous) store.putAsked(userId, def.id, date, previous);
  }
}
