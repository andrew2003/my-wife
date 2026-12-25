import { SETTINGS } from "@my-wife/contracts";

export type BreakKind = "break" | "long_break";

/** User-configurable pomodoro lengths (`schedule.pomodoro_*`); never hard-coded. */
export interface PomodoroSettings {
  workMinutes: number;
  shortMinutes: number;
  longMinutes: number;
  longEvery: number;
}

export interface BreakPlan {
  kind: BreakKind;
  minutes: number;
}

/** Longest session a start may ask for; no settings key yet, so it is an injected option. */
export const DEFAULT_SESSION_MAX_MINUTES = 240;

/** Technical ceiling of a break or pause: a day. Far longer ones overflow a date (#1789). */
export const MAX_BREAK_MINUTES = 1440;

/** Pure: the break that follows the `completedCount`-th completed pomodoro (1-based). */
export function planBreak(
  completedCount: number,
  s: Pick<PomodoroSettings, "shortMinutes" | "longMinutes" | "longEvery">,
): BreakPlan {
  const long = completedCount > 0 && completedCount % s.longEvery === 0;
  return long
    ? { kind: "long_break", minutes: s.longMinutes }
    : { kind: "break", minutes: s.shortMinutes };
}

/** Pure: how many pomodoros fit the block length (at least one); the last one may be shorter. */
export function pomodoroCount(blockMinutes: number, workMinutes: number): number {
  return Math.max(1, Math.ceil(blockMinutes / workMinutes));
}

const KEYS = {
  workMinutes: "schedule.pomodoro_work_minutes",
  shortMinutes: "schedule.pomodoro_break_minutes",
  longMinutes: "schedule.pomodoro_long_break_minutes",
  longEvery: "schedule.pomodoro_long_break_every",
} as const;

/**
 * Reads each value from the answers; invalid or missing values fall back to the registry default.
 * Lengths are cut to what a session can hold, so the pomodoro count matches the real length.
 */
export function resolvePomodoroSettings(
  answers: Record<string, unknown>,
  maxWorkMinutes = DEFAULT_SESSION_MAX_MINUTES,
): PomodoroSettings {
  const pick = (key: (typeof KEYS)[keyof typeof KEYS]): number => {
    const v = answers[key];
    return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : SETTINGS[key].default;
  };
  return {
    workMinutes: Math.min(pick(KEYS.workMinutes), maxWorkMinutes),
    shortMinutes: Math.min(pick(KEYS.shortMinutes), MAX_BREAK_MINUTES),
    longMinutes: Math.min(pick(KEYS.longMinutes), MAX_BREAK_MINUTES),
    longEvery: pick(KEYS.longEvery),
  };
}
