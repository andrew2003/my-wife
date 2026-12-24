import { isPastGrace } from "./checkin-lateness";
import { overlapsOutage, type Outage } from "./outages";
import { wakeTimeOf } from "./routine-blocks";
import { zoneParts, zoneSetting, zonedInstant } from "./review";
import { effectiveDef, type RoutineDef } from "./routine-defs";
import type { RoutineLevel, RoutineStore, WakeAsk } from "./routines";
import { nightsOn, type SleepNight, type SleepStore } from "./sleep";
import {
  isWakeNeutral,
  isWithinGrace,
  photoChallengeOf,
  type WakeChallenge,
  type WakeStore,
} from "./wake";

const MINUTE_MS = 60_000;
/** A night counts as over this long after bedtime; the sleep job ignores later arrivals too. */
const NIGHT_SPAN_MS = 12 * 60 * MINUTE_MS;

export type WeekMark = "kept" | "late" | "none";

/** What the recorded facts say about one routine on one local day. */
export type DayOutcome = "on_time" | "late" | "none" | "excused";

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
  /** A day whose window overlaps one is never late and does not break the streak. */
  outages?: readonly Outage[];
  /** Since when check-ins are held: an unchecked day that began earlier is not late. */
  checkinsHeldSince?: Date;
}

function dayParts(date: string) {
  return {
    y: Number(date.slice(0, 4)),
    mo: Number(date.slice(5, 7)),
    d: Number(date.slice(8, 10)),
  };
}

/**
 * True when the routine went to `commit` on that very day, after `closedMs`: the day is then not
 * held against the user. Earlier days keep what was tracked. `closedMs` is the window end for meals
 * and custom routines, as no fault follows a window never seen open at `commit`, and the deadline
 * for the wake button.
 */
function raisedAfterWindow(
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  closedMs: number,
): boolean {
  if (!def.committedSince) return false;
  const since = Date.parse(def.committedSince);
  const p = zoneParts(since, zoneSetting(raw["calendar.time_zone"]));
  const { y, mo, d } = dayParts(date);
  return since > closedMs && p.y === y && p.mo === mo && p.d === d;
}

/** A wake-up answered by the I-am-up button. */
function buttonOutcome(
  facts: WeekFacts,
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  trackedMs: number,
  nowMs: number,
): DayOutcome {
  const ask = facts.routineStore.getWakeAsk(def.userId, date);
  if (!ask) return "none";
  const deadlineMs = Date.parse(ask.wakeAt) + ask.graceMinutes * MINUTE_MS;
  if (deadlineMs < trackedMs) return "none";
  const at = facts.routineStore.getCheckin(def.userId, "wake", date);
  if (!at && raisedAfterWindow(def, raw, date, deadlineMs)) return "none";
  return wakeAskOutcome(ask, at, nowMs);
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

/** From when a check-in of the day was possible to its deadline (UTC ms). */
function checkinSpan(
  facts: WeekFacts,
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  night?: SleepNight,
): [number, number] {
  const grace = def.commit.graceMinutes * MINUTE_MS;
  const { y, mo, d } = dayParts(date);
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const at = (hhmm: string) =>
    zonedInstant(y, mo, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), zone);
  if (def.id === "wake") {
    const sent =
      facts.wakeStore.forDay(def.userId, date) ?? facts.routineStore.getWakeAsk(def.userId, date);
    const wakeMs = sent ? Date.parse(sent.wakeAt) : at(wakeTimeOf(raw, date));
    return [wakeMs, wakeMs + (sent?.graceMinutes ?? def.commit.graceMinutes) * MINUTE_MS];
  }
  if (def.id === "sleep") {
    const bedtimeMs = night ? Date.parse(night.bedtimeAt) : at(def.time);
    return [bedtimeMs, bedtimeMs + grace];
  }
  const asked = facts.routineStore.getAsked(def.userId, def.id, date);
  if (asked) {
    return [asked.startMs ?? asked.dueMs, asked.dueMs + asked.graceMinutes * MINUTE_MS];
  }
  return [at(def.window?.from ?? def.time), at(def.window?.to ?? def.time) + grace];
}

/** The recorded outcome of the day, `excused` when an outage overlaps it and it is not on time. */
export function dayOutcome(
  facts: WeekFacts,
  stored: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  now: Date,
): DayOutcome {
  const { y, mo, d } = dayParts(date);
  const dayMs = zonedInstant(y, mo, d, 0, 0, zoneSetting(raw["calendar.time_zone"]));
  // A day is judged by what was in force then, which a loosening since has not moved.
  const def = effectiveDef(stored, dayMs);
  if (def.id !== "sleep") return judgedOutcome(facts, def, raw, date, now);
  const nights = nightsOn(facts.sleepStore, def.userId, date);
  if (nights.length < 2) return judgedOutcome(facts, def, raw, date, now, nights[0]);
  // Two nights on one date (#1735): the worst of the two marks it.
  const outcomes = nights.map((night) => judgedOutcome(facts, def, raw, date, now, night));
  return (["late", "excused", "none"] as const).find((o) => outcomes.includes(o)) ?? "on_time";
}

/** The outcome of the day, or of one of its nights, with the outage excuse applied. */
function judgedOutcome(
  facts: WeekFacts,
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  now: Date,
  night?: SleepNight,
): DayOutcome {
  const outcome = recordedOutcome(facts, def, raw, date, now, night);
  if (outcome === "on_time" || !facts.outages?.length) return outcome;
  // Activity seen past bedtime is positive evidence, outage or not.
  if (night?.bedtimeMissedAt) return outcome;
  return overlapsOutage(facts.outages, ...checkinSpan(facts, def, raw, date, night))
    ? "excused"
    : outcome;
}

/**
 * Outcome of one routine on one local day, from hard facts only: the wake photo grade or button check-in, the
 * bedtime-missed fact of the night, or the check-in time against the deadline (window end, or the
 * routine time, plus the grace). A deadline that has not passed without a check-in is `none`, and
 * so is a day whose deadline passed before the routine was tracked (`def.trackedSince`). A meal or
 * custom day with no check-in is also `none` when its deadline passed before `def.seededAt`.
 */
function recordedOutcome(
  facts: WeekFacts,
  def: RoutineDef,
  raw: Record<string, unknown>,
  date: string,
  now: Date,
  night?: SleepNight,
): DayOutcome {
  const nowMs = now.getTime();
  const grace = def.commit.graceMinutes * MINUTE_MS;
  const trackedMs = def.trackedSince ? Date.parse(def.trackedSince) : -Infinity;
  if (def.id === "wake") {
    const c = photoChallengeOf(facts.wakeStore, def.userId, date);
    if (!c) return buttonOutcome(facts, def, raw, date, trackedMs, nowMs);
    // A challenge keeps the grace in force when it was sent; the card may have changed since.
    const graceMinutes = c.graceMinutes ?? def.commit.graceMinutes;
    if (Date.parse(c.wakeAt) + graceMinutes * MINUTE_MS < trackedMs) return "none";
    return wakeChallengeOutcome(c, graceMinutes, nowMs);
  }
  if (def.id === "sleep") {
    if (!night || Date.parse(night.bedtimeAt) + grace < trackedMs) return "none";
    if (night.bedtimeMissedAt || night.state === "late" || night.state === "missed") return "late";
    return nowMs >= Date.parse(night.bedtimeAt) + NIGHT_SPAN_MS ? "on_time" : "none";
  }
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const { y, mo, d } = dayParts(date);
  const end = def.window?.to ?? def.time;
  // A day that was asked about is judged by what the question said.
  const asked = facts.routineStore.getAsked(def.userId, def.id, date);
  const dueMs =
    asked?.dueMs ?? zonedInstant(y, mo, d, Number(end.slice(0, 2)), Number(end.slice(3, 5)), zone);
  const graceMinutes = asked?.graceMinutes ?? def.commit.graceMinutes;
  const deadline = dueMs + graceMinutes * MINUTE_MS;
  const late = (ms: number) => isPastGrace(dueMs, ms, graceMinutes);
  if (deadline < trackedMs) return "none";
  const at = facts.routineStore.getCheckin(def.userId, def.id, date);
  if (at) return late(Date.parse(at)) ? "late" : "on_time";
  if (def.seededAt && deadline < Date.parse(def.seededAt)) return "none";
  const heldSince = facts.checkinsHeldSince;
  if (heldSince && zonedInstant(y, mo, d, 0, 0, zone) < heldSince.getTime()) return "excused";
  if (raisedAfterWindow(def, raw, date, dueMs)) return "none";
  if (!late(nowMs)) return "none";
  // Quiet hours kept the question from the user: not late, and the streak goes on.
  return asked && !asked.reachable ? "excused" : "late";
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
 * undecided (`none`) does not break the streak, it is skipped, and so is every excused day; any
 * other day that is not on time ends it. Pure.
 */
export function countStreak(newestFirst: readonly DayOutcome[]): number {
  let i = newestFirst[0] === "none" ? 1 : 0;
  let n = 0;
  for (; i < newestFirst.length; i++) {
    if (newestFirst[i] === "excused") continue;
    if (newestFirst[i] !== "on_time") break;
    n++;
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
    if (k > 0 && o !== "on_time" && o !== "excused") break;
    if (k === 0 && o === "late") break;
  }
  return countStreak(outcomes);
}
