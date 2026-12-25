/**
 * A routine below `commit` moved after its question or message was sent (#1751): the day is judged
 * by the later time at once, and the jobs send again when it comes. A committed routine keeps the
 * deadline of its question, and a day already checked in stays as it is.
 */
import { customOccurrence, dateAround } from "./custom-checkin";
import { zoneSetting, zonedInstant } from "./review";
import { resolveCommitSettings } from "./routine-commit";
import { effectiveDef, type RoutineDef } from "./routine-defs";
import {
  buildStarterRoutines,
  type AskedCheckin,
  type RoutineDeps,
  type RoutineStore,
} from "./routines";

interface SentTimes {
  dueMs: number;
  startMs?: number;
}

/** A meal's window on one local day, as instants in the zone of `raw`. */
function windowTimes(
  window: { from: string; to: string },
  raw: Record<string, unknown>,
  date: string,
): Required<SentTimes> {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const instant = (hhmm: string) =>
    zonedInstant(y, mo, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), zone);
  return { startMs: instant(window.from), dueMs: instant(window.to) };
}

/** The times of the routine on one local day, as the jobs that send it see them. */
function timesOf(
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  at: Date,
): SentTimes | undefined {
  if (def.kind === "custom") return customOccurrence(def, raw, date);
  const window = effectiveDef(def, at.getTime()).window;
  return window && windowTimes(window, raw, date);
}

/** Moves the record of one day to `times` when they are later than what was sent. */
function followTimes(
  store: RoutineStore,
  userId: string,
  routineId: string,
  raw: Record<string, unknown>,
  date: string,
  times: SentTimes,
): void {
  const record = store.getAsked(userId, routineId, date);
  if (!record?.trackOnly || store.getCheckin(userId, routineId, date)) return;
  const { sent: previous, ...current } = record;
  const sent: Omit<AskedCheckin, "sent"> = previous ?? current;
  if (times.dueMs > sent.dueMs) {
    store.putAsked(userId, routineId, date, {
      ...sent,
      dueMs: times.dueMs,
      ...(times.startMs === undefined ? {} : { startMs: times.startMs }),
      graceMinutes: resolveCommitSettings(raw, routineId, times.dueMs).graceMinutes,
      sent,
    });
  } else if (previous) store.putAsked(userId, routineId, date, previous);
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
    const times = timesOf(def, raw, date, at);
    if (times) followTimes(store, userId, def.id, raw, date, times);
  }
}

/**
 * A time saved while a question or message was being sent found no record to move, or one the
 * send then replaced (#1763). To be called once the record is written: it reads the time again.
 * `sentWith` are the settings of the send; their zone is kept, so only a new time counts.
 */
export async function followMoveDuringSend(
  deps: RoutineDeps,
  userId: string,
  sentWith: Record<string, unknown>,
  routineId: string,
  date: string,
): Promise<void> {
  const fresh = await deps.readSettings(userId);
  const raw = { ...fresh, "calendar.time_zone": sentWith["calendar.time_zone"] };
  const own = deps.customRoutines?.(userId).find((d) => d.id === routineId);
  const window = own
    ? undefined
    : buildStarterRoutines(raw).find((r) => r.id === routineId)?.window;
  const times = own ? customOccurrence(own, raw, date) : window && windowTimes(window, raw, date);
  if (times) followTimes(deps.store, userId, routineId, raw, date, times);
}
