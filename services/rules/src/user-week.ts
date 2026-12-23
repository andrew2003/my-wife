/**
 * The boundaries of the user's weeks. After a time zone change every week that ends no later than
 * the close the running week had in the old zone keeps the old zone, also after further changes;
 * later boundaries are local midnights of the new zone (spec 40 section 2). Weeks stay contiguous: the first week in the new
 * zone starts at the instant the running week closed.
 */
import { localMidnight, WEEKDAYS, type Weekday } from "./rule-change";

export type WeekZone = {
  timeZone: string;
  /** The zone before the latest change, and the last week close that still belongs to it. */
  previousZone?: PastZone;
  /** The zones of the changes before that one, oldest first. */
  earlierZones?: PastZone[];
};

export type PastZone = { timeZone: string; until: string };

export type WeekCalendar = WeekZone & { weekStartDay: Weekday };

const DAY_MS = 86_400_000;

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The calendar day of an instant in `timeZone`, `YYYY-MM-DD`. */
export const localDay = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);

/** The instant at which the week that starts on `day` begins. */
function weekBoundary(day: string, zone: WeekZone): Date {
  const past = [...(zone.earlierZones ?? []), ...(zone.previousZone ? [zone.previousZone] : [])];
  for (const previous of past) {
    const old = localMidnight(day, previous.timeZone);
    if (old.getTime() <= Date.parse(previous.until)) return old;
  }
  return localMidnight(day, zone.timeZone);
}

/** The user's week: seven local days from the start of `firstDay`, end exclusive. */
export function userWeekWindow(firstDay: string, zone: string | WeekZone) {
  const weekZone = typeof zone === "string" ? { timeZone: zone } : zone;
  return {
    from: weekBoundary(firstDay, weekZone),
    to: weekBoundary(addDays(firstDay, 7), weekZone),
  };
}

/** The user's week that contains the instant `at`. */
export function userWeekOf(at: Date, calendar: WeekCalendar) {
  const { timeZone, weekStartDay } = calendar;
  // A first guess by calendar days in the current zone; around a zone change it can be one week
  // off. Never derived from an instant: where daylight saving skips midnight, the computed week
  // start can fall on the day before.
  const today = localDay(at, timeZone);
  const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay();
  let endDay = addDays(today, (WEEKDAYS.indexOf(weekStartDay) - weekday + 7) % 7 || 7);
  while (weekBoundary(endDay, calendar) <= at) endDay = addDays(endDay, 7);
  while (weekBoundary(addDays(endDay, -7), calendar) > at) endDay = addDays(endDay, -7);
  const firstDay = addDays(endDay, -7);
  return { firstDay, ...userWeekWindow(firstDay, calendar) };
}
