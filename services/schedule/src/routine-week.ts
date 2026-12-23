import { isPastGrace } from "./checkin-lateness";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import type { RoutineDef } from "./routine-defs";
import type { RoutineLevel, RoutineStore, WakeAsk } from "./routines";
import type { SleepStore } from "./sleep";
import { isWakeNeutral, isWithinGrace, type WakeChallenge, type WakeStore } from "./wake";

const MINUTE_MS = 60_000;
/** A night counts as over this long after bedtime; the sleep job ignores later arrivals too. */
const NIGHT_SPAN_MS = 12 * 60 * MINUTE_MS;

export type WeekMark = "kept" | "late" | "none";

/** What the recorded facts say about one routine on one local day. */
export type DayOutcome = "on_time" | "late" | "none";

/**
 * Mark of one chip of the routine week strip (Q-BF, option A). Green (`kept`) is on time, amber
 * (`late`) is late or missed, grey (`none`) is not due, not yet come, or the routine is `off` or
 * `remind` (nothing is recorded there). Pure; the caller passes `today` (the user's local day).
 */
export function markRoutineDay(input: {
  level: RoutineLevel;
  date: string;
  today: string;
  outcome: DayOutcome;
}): WeekMark {
  if (input.level !== "track" && input.level !== "commit") return "none";
  if (input.date > input.today) return "none";
  return input.outcome === "on_time" ? "kept" : input.outcome === "late" ? "late" : "none";
}

/** Stores the marks are read from. */
export interface WeekFacts {
  routineStore: RoutineStore;
  wakeStore: WakeStore;
  sleepStore: SleepStore;
}

function dayParts(date: string) {
  return {
    y: Number(date.slice(0, 4)),
    mo: Number(date.slice(5, 7)),
    d: Number(date.slice(8, 10)),
  };
}

/** A wake-up answered by the I-am-up button. */
function buttonOutcome(
  facts: WeekFacts,
  userId: string,
  date: string,
  trackedMs: number,
  nowMs: number,
): DayOutcome {
  const ask = facts.routineStore.getWakeAsk(userId, date);
  if (!ask) return "none";
  if (Date.parse(ask.wakeAt) + ask.graceMinutes * MINUTE_MS < trackedMs) return "none";
  return wakeAskOutcome(ask, facts.routineStore.getCheckin(userId, "wake", date), nowMs);
}

/** The I-am-up button of one morning, judged with the grace it was sent with. */
export function wakeAskOutcome(ask: WakeAsk, at: string | undefined, nowMs: number): DayOutcome {
  const late = (ms: number) => isPastGrace(Date.parse(ask.wakeAt), ms, ask.graceMinutes);
  if (at) return ask.excused || !late(Date.parse(at)) ? "on_time" : "late";
  return !ask.excused && late(nowMs) ? "late" : "none";
}

/** The photo challenge of one morning; `graceMinutes` is the grace it was sent with. */
export function wakeChallengeOutcome(
  c: WakeChallenge,
  graceMinutes: number,
  nowMs: number,
): DayOutcome {
  if (isWakeNeutral(c)) return "none";
  if (c.state === "graded" && c.grade === "pass" && c.receivedAt) {
    if (c.excused) return "on_time";
    return isWithinGrace(c.wakeAt, c.receivedAt, graceMinutes) ? "on_time" : "late";
  }
  // With no accepted photo by the grace the morning is late, also while photos are still taken.
  const missed = isPastGrace(Date.parse(c.wakeAt), nowMs, graceMinutes);
  return c.state === "graded" || missed ? "late" : "none";
}

/**
 * Outcome of one routine on one local day, from hard facts only: the wake photo grade or button check-in, the
 * bedtime-missed fact of the night, or the check-in time against the deadline (window end, or the
 * routine time, plus the grace). A deadline that has not passed without a check-in is `none`, and
 * so is a day whose deadline passed before the routine was tracked (`def.trackedSince`). A meal or
 * custom day with no check-in is also `none` when its deadline passed before `def.seededAt`.
 */
export function dayOutcome(
  facts: WeekFacts,
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  now: Date,
): DayOutcome {
  const nowMs = now.getTime();
  const grace = def.commit.graceMinutes * MINUTE_MS;
  const trackedMs = def.trackedSince ? Date.parse(def.trackedSince) : -Infinity;
  if (def.id === "wake") {
    const c = facts.wakeStore.forDay(def.userId, date);
    if (!c) return buttonOutcome(facts, def.userId, date, trackedMs, nowMs);
    // A challenge keeps the grace in force when it was sent; the card may have changed since.
    const graceMinutes = c.graceMinutes ?? def.commit.graceMinutes;
    if (Date.parse(c.wakeAt) + graceMinutes * MINUTE_MS < trackedMs) return "none";
    return wakeChallengeOutcome(c, graceMinutes, nowMs);
  }
  if (def.id === "sleep") {
    const night = facts.sleepStore.get(def.userId, date);
    if (!night || Date.parse(night.bedtimeAt) + grace < trackedMs) return "none";
    if (night.bedtimeMissedAt || night.state === "late" || night.state === "missed") return "late";
    return nowMs >= Date.parse(night.bedtimeAt) + NIGHT_SPAN_MS ? "on_time" : "none";
  }
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const { y, mo, d } = dayParts(date);
  const end = def.window?.to ?? def.time;
  const dueMs = zonedInstant(y, mo, d, Number(end.slice(0, 2)), Number(end.slice(3, 5)), zone);
  const deadline = dueMs + grace;
  const late = (ms: number) => isPastGrace(dueMs, ms, def.commit.graceMinutes);
  if (deadline < trackedMs) return "none";
  const at = facts.routineStore.getCheckin(def.userId, def.id, date);
  if (at) return late(Date.parse(at)) ? "late" : "on_time";
  if (def.seededAt && deadline < Date.parse(def.seededAt)) return "none";
  return late(nowMs) ? "late" : "none";
}

/** The seven marks of the strip for one routine. `dates` are the local days of the week. */
export function weekMarks(
  facts: WeekFacts,
  def: RoutineDef,
  level: RoutineLevel,
  raw: Record<string, unknown>,
  dates: readonly string[],
  now: Date,
): Array<{ date: string; mark: WeekMark }> {
  const p = zoneParts(now.getTime(), zoneSetting(raw["calendar.time_zone"]));
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  return dates.map((date) => ({
    date,
    mark: markRoutineDay({
      level,
      date,
      today,
      outcome: date > today ? "none" : dayOutcome(facts, def, raw, date, now),
    }),
  }));
}

/** How many local days back the streak looks; a longer streak is shown as this many. */
export const STREAK_LOOKBACK_DAYS = 366;

/**
 * Consecutive on-time days from stored outcomes, newest first (index 0 is today). Today still
 * undecided (`none`) does not break the streak, it is skipped; any other day that is not on time
 * ends it. Pure.
 */
export function countStreak(newestFirst: readonly DayOutcome[]): number {
  let i = newestFirst[0] === "none" ? 1 : 0;
  let n = 0;
  while (i < newestFirst.length && newestFirst[i] === "on_time") {
    n++;
    i++;
  }
  return n;
}

/**
 * Consecutive kept days of one routine up to `now`, from the same facts as the week strip. Only
 * `track` and `commit` record anything; at other levels the streak is 0.
 */
export function routineStreak(
  facts: WeekFacts,
  def: RoutineDef,
  level: RoutineLevel,
  raw: Record<string, unknown>,
  now: Date,
): number {
  if (level !== "track" && level !== "commit") return 0;
  const p = zoneParts(now.getTime(), zoneSetting(raw["calendar.time_zone"]));
  const base = Date.UTC(p.y, p.mo - 1, p.d);
  const outcomes: DayOutcome[] = [];
  for (let k = 0; k < STREAK_LOOKBACK_DAYS; k++) {
    const date = new Date(base - k * 86_400_000).toISOString().slice(0, 10);
    const o = dayOutcome(facts, def, raw, date, now);
    outcomes.push(o);
    if (k > 0 && o !== "on_time") break;
    if (k === 0 && o === "late") break;
  }
  return countStreak(outcomes);
}
