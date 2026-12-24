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

/**
 * Pure: the first day of a cycle that opens at `openedAt`: `draftedFirstDay` moved forward by whole
 * weeks to the latest such day on or before the local opening date, so a late funding never opens
 * a cycle already in a later week and the week start day stays. It never moves backwards.
 */
export function openedFirstDay(
  draftedFirstDay: string,
  openedAt: Date,
  timeZone: string = DEFAULT_ZONE,
): string {
  const weeksLate = Math.max(weekNumberOf(draftedFirstDay, openedAt, timeZone) - 1, 0);
  return new Date(dayStart(draftedFirstDay) + weeksLate * WEEK_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** What week membership needs of a budget record. */
export interface CycleWeeks {
  cycle: { id: string; firstDay: string; weeks: number };
  /** The user's switch-over, attached with `withZoneSwitch` for reading; never stored. */
  zoneSwitch?: TimeZoneSwitch;
  /** `endsAt` is the first instant after a closed week, as it was fixed for its close. */
  closedWeeks?: readonly { cycleId: string; weekIndex: number; endsAt?: string }[];
}

/**
 * Pure: `weekNumberOf` for a record, keeping the boundaries of its weeks. A week with no stored end
 * ends where `weekEndsAt` will close it, so a switch-over counts before the close is handled. An
 * instant before the stored end of a closed week is never in a later week, one at or after it never
 * in that week or an earlier one, so a later time zone change counts nothing twice and drops
 * nothing.
 */
export function weekNumberIn(
  record: {
    cycle: Pick<CycleWeeks["cycle"], "id" | "firstDay">;
    closedWeeks?: CycleWeeks["closedWeeks"];
    zoneSwitch?: TimeZoneSwitch;
  },
  at: Date,
  timeZone: string = DEFAULT_ZONE,
): number {
  let week = weekNumberOf(record.cycle.firstDay, at, timeZone);
  if (record.zoneSwitch) {
    const settings = { [TIME_ZONE_SWITCH_SETTING]: record.zoneSwitch };
    const endOf = (index: number) => {
      const lastDay = dayStart(record.cycle.firstDay) + (index * WEEK_DAYS - 1) * DAY_MS;
      const day = new Date(lastDay).toISOString().slice(0, 10);
      return Date.parse(weekEndsAt(day, timeZone, settings));
    };
    while (at.getTime() >= endOf(week)) week += 1;
    while (at.getTime() < endOf(week - 1)) week -= 1;
  }
  for (const closed of record.closedWeeks ?? []) {
    if (closed.cycleId !== record.cycle.id || !closed.endsAt) continue;
    week =
      at.getTime() < Date.parse(closed.endsAt)
        ? Math.min(week, closed.weekIndex)
        : Math.max(week, closed.weekIndex + 1);
  }
  return week;
}

/** Pure: `weekNumberIn` clamped to the weeks of the cycle. */
export function weekIndexIn(record: CycleWeeks, at: Date, timeZone?: string): number {
  return Math.min(Math.max(weekNumberIn(record, at, timeZone), 1), record.cycle.weeks);
}

/** Day ends already searched, by `day|zone`: week membership asks for the same few over and over. */
const dayEnds = new Map<string, number>();
const MAX_CACHED_DAY_ENDS = 10_000;

/** Pure: the last millisecond of the local date `day` (`YYYY-MM-DD`) in `timeZone`. */
export function localDayEnd(day: string, timeZone: string = DEFAULT_ZONE): Date {
  const key = `${day}|${timeZone}`;
  const known = dayEnds.get(key);
  if (known !== undefined) return new Date(known);
  // No zone is more than 36 hours from UTC, so the first instant of a later date lies in between.
  let low = dayStart(day) + DAY_MS - 36 * 3_600_000;
  let high = low + 72 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localDate(new Date(middle), timeZone) > day) high = middle;
    else low = middle;
  }
  if (dayEnds.size >= MAX_CACHED_DAY_ENDS) dayEnds.clear();
  dayEnds.set(key, low);
  return new Date(low);
}

/** Key under which the budget settings reader carries identity's latest zone switch-over. */
export const TIME_ZONE_SWITCH_SETTING = "internal.time_zone_switch";

/** Week boundaries up to `switchesAt` were measured in `fromZone`. */
export interface PastZoneSwitch {
  fromZone: string;
  switchesAt: string;
}

/** The latest time zone switch-over: the running week keeps the old zone until `switchesAt`. */
export interface TimeZoneSwitch extends PastZoneSwitch {
  toZone: string;
  /** The switch-overs before this one, oldest first. */
  earlier?: PastZoneSwitch[];
}

/** Pure: the old zone and instant of one switch-over from untrusted input, or undefined. */
function pastSwitchFrom(value: unknown): PastZoneSwitch | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { fromZone, switchesAt } = value as Record<string, unknown>;
  if (typeof fromZone !== "string") return undefined;
  if (typeof switchesAt !== "string" || Number.isNaN(Date.parse(switchesAt))) return undefined;
  return { fromZone, switchesAt };
}

/** Pure: a well-formed switch-over from untrusted input, or undefined. */
export function timeZoneSwitchFrom(value: unknown): TimeZoneSwitch | undefined {
  const latest = pastSwitchFrom(value);
  if (!latest) return undefined;
  const { toZone, earlier } = value as Record<string, unknown>;
  if (typeof toZone !== "string") return undefined;
  const older = (Array.isArray(earlier) ? earlier : []).flatMap((e) => pastSwitchFrom(e) ?? []);
  return { ...latest, toZone, ...(older.length > 0 ? { earlier: older } : {}) };
}

/**
 * Pure: the settings with `calendar.time_zone` set to the zone in force at `now`: the old zone
 * until the running week has closed, the new one after. The switch-over is kept for `weekEndsAt`.
 */
export function applyTimeZoneSwitch<T extends Record<string, unknown>>(
  values: T,
  value: unknown,
  now: Date,
): T {
  const found = timeZoneSwitchFrom(value);
  if (!found) return values;
  const zone = now.getTime() < Date.parse(found.switchesAt) ? found.fromZone : found.toZone;
  return { ...values, "calendar.time_zone": zone, [TIME_ZONE_SWITCH_SETTING]: found };
}

/** Pure: the switch-over the budget settings reader carries, if any. */
export function zoneSwitchOf(settings: Record<string, unknown>): TimeZoneSwitch | undefined {
  return timeZoneSwitchFrom(settings[TIME_ZONE_SWITCH_SETTING]);
}

/** Pure: a copy of `record` whose week membership follows `zoneSwitch`. For reading only. */
export function withZoneSwitch<T extends object>(
  record: T,
  zoneSwitch: TimeZoneSwitch | undefined,
): T & { zoneSwitch?: TimeZoneSwitch } {
  return zoneSwitch ? { ...record, zoneSwitch } : record;
}

/**
 * Pure: the first instant after the week whose last local day is `lastDay`. A week that ends no
 * later than a zone switch-over keeps the zone in force before it, also after further changes;
 * any other week ends in `timeZone`.
 */
export function weekEndsAt(
  lastDay: string,
  timeZone: string,
  settings: Record<string, unknown>,
): string {
  const found = zoneSwitchOf(settings);
  for (const past of found ? [...(found.earlier ?? []), found] : []) {
    const oldEnd = localDayEnd(lastDay, past.fromZone).getTime() + 1;
    if (oldEnd <= Date.parse(past.switchesAt)) return new Date(oldEnd).toISOString();
  }
  return new Date(localDayEnd(lastDay, timeZone).getTime() + 1).toISOString();
}
