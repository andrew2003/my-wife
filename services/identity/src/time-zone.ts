import type { Weekday } from "@my-wife/contracts";

const WEEKDAYS: readonly Weekday[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** Internal record key (not a registry setting) holding the latest zone switch-over. */
export const TIME_ZONE_SWITCH_KEY = "internal.time_zone_switch";

const DAY_MS = 86_400_000;

export function isValidTimeZone(zone: string): boolean {
  if (zone.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a zone. */
function localParts(at: Date, zone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    y: n("year"),
    m: n("month"),
    d: n("day"),
    h: n("hour"),
    mi: n("minute"),
    s: n("second"),
  };
}

/** Offset of the zone from UTC at an instant, in milliseconds. */
function offsetMs(at: Date, zone: string): number {
  const p = localParts(at, zone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant at which local midnight of the given calendar day starts in the zone. */
function localMidnight(y: number, m: number, d: number, zone: string): Date {
  const wall = Date.UTC(y, m - 1, d);
  let guess = new Date(wall - offsetMs(new Date(wall), zone));
  guess = new Date(wall - offsetMs(guess, zone));
  return guess;
}

/** Local midnight that starts the week `weeksAhead` weeks after the week containing `at`. */
function weekStartAfter(at: Date, zone: string, weekStartDay: Weekday, weeksAhead: number): Date {
  const p = localParts(at, zone);
  const weekday = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
  const sinceStart = (weekday - WEEKDAYS.indexOf(weekStartDay) + 7) % 7;
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d) + (7 * weeksAhead - sinceStart) * DAY_MS);
  return localMidnight(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), zone);
}

export type TimeZoneChangePlan = {
  /** The running week keeps the instant it already had (old zone). */
  runningWeekClosesAt: string;
  /** The next week closes at the end of its last local day in the new zone. */
  nextWeekClosesAt: string;
};

/**
 * Clock times never move on a zone change; only the week boundaries matter. `now` is a
 * parameter so the result can be simulated.
 */
export function planTimeZoneChange(input: {
  now: Date;
  fromZone: string;
  toZone: string;
  weekStartDay: Weekday;
}): TimeZoneChangePlan {
  const running = weekStartAfter(input.now, input.fromZone, input.weekStartDay, 1);
  // The next week starts on the calendar day the running week ends; its last day ends 7 days
  // later, measured on that calendar in the new zone.
  const start = localParts(running, input.fromZone);
  const end = new Date(Date.UTC(start.y, start.m - 1, start.d) + 7 * DAY_MS);
  const nextEnd = localMidnight(
    end.getUTCFullYear(),
    end.getUTCMonth() + 1,
    end.getUTCDate(),
    input.toZone,
  );
  return {
    runningWeekClosesAt: running.toISOString(),
    nextWeekClosesAt: nextEnd.toISOString(),
  };
}
