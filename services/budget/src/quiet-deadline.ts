/**
 * The deadline of a question asked in quiet hours (#1658). `notify` holds it until they end
 * (spec 31 section 1), so the deadline rule must not run out before the user can see it: the
 * expiry clock starts at delivery. Time is a parameter.
 */
import { SETTINGS, type SettingKey, type TimeRange } from "@my-wife/contracts";
import { timeZoneFrom } from "./onboarding";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** More than the longest quiet period, a day, on the longest local day. */
const MAX_QUIET_MINUTES = 2 * 24 * 60;

const minutesOfDay = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
};

/**
 * Pure: when the quiet period containing `at` ends, or undefined outside quiet hours. `from` is
 * inclusive, `to` exclusive, the range may cross midnight and `from == to` is empty, as in
 * `notify`. Walked minute by minute, so a clock change needs no special case.
 */
function quietEndAfter(at: Date, range: TimeRange, timeZone: string): Date | undefined {
  const from = minutesOfDay(range.from);
  const to = minutesOfDay(range.to);
  if (from === to) return undefined;
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const isQuiet = (ms: number) => {
    const local = minutesOfDay(format.format(ms));
    return from < to ? local >= from && local < to : local >= from || local < to;
  };
  if (!isQuiet(at.getTime())) return undefined;
  let ms = Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS;
  for (let i = 0; i < MAX_QUIET_MINUTES && isQuiet(ms); i += 1) ms += MINUTE_MS;
  return new Date(ms);
}

/**
 * Pure: `deadline`, unless the question is asked in quiet hours and would run out before they
 * end; then `windowHours` after they end. A question asked outside them was seen at once, and one
 * still open when they end is sent then, so both keep their deadline.
 */
export function questionDeadline(input: {
  askedAt: Date;
  deadline: Date;
  windowHours: number;
  quietHours: TimeRange;
  timeZone: string;
}): Date {
  const { askedAt, deadline, windowHours, quietHours, timeZone } = input;
  const end = quietEndAfter(askedAt, quietHours, timeZone);
  if (!end || deadline.getTime() > end.getTime()) return deadline;
  return new Date(end.getTime() + windowHours * HOUR_MS);
}

/** `questionDeadline` with the user's `notify.quiet_hours` and `calendar.time_zone`. */
export function questionDeadlineFromSettings(
  settings: Partial<Record<SettingKey, unknown>>,
  askedAt: Date,
  deadline: Date,
  windowHours: number,
): string {
  const quiet = SETTINGS["notify.quiet_hours"].schema.safeParse(settings["notify.quiet_hours"]);
  return questionDeadline({
    askedAt,
    deadline,
    windowHours,
    quietHours: quiet.success ? quiet.data : SETTINGS["notify.quiet_hours"].default,
    timeZone: timeZoneFrom(settings),
  }).toISOString();
}
