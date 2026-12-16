import { SETTINGS } from "@my-wife/contracts";
import { localDate } from "./onboarding";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const DEFAULT_ZONE = SETTINGS["calendar.time_zone"].default;
const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

/**
 * Pure: the week of the local date of `at` in `timeZone`, counted from `firstDay` (week 1) and not
 * clamped: below 1 before the cycle, above its number of weeks after its nominal end.
 */
export function weekNumberOf(firstDay: string, at: Date, timeZone: string = DEFAULT_ZONE): number {
  const days = (dayStart(localDate(at, timeZone)) - dayStart(firstDay)) / DAY_MS;
  return Math.floor(days / WEEK_DAYS) + 1;
}

/** Pure: `weekNumberOf` clamped to the weeks of the cycle, `1..weeks`. */
export function currentWeekIndex(
  firstDay: string,
  weeks: number,
  at: Date,
  timeZone: string = DEFAULT_ZONE,
): number {
  return Math.min(Math.max(weekNumberOf(firstDay, at, timeZone), 1), weeks);
}

/** Pure: the last millisecond of the local date `day` (`YYYY-MM-DD`) in `timeZone`. */
export function localDayEnd(day: string, timeZone: string = DEFAULT_ZONE): Date {
  // No zone is more than 36 hours from UTC, so the first instant of a later date lies in between.
  let low = dayStart(day) + DAY_MS - 36 * 3_600_000;
  let high = low + 72 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localDate(new Date(middle), timeZone) > day) high = middle;
    else low = middle;
  }
  return new Date(low);
}
