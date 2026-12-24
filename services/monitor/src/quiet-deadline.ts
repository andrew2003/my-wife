/**
 * The deadline of a question asked in quiet hours (#1662). `notify` holds it until they end
 * (spec 31 section 1) and the expiry clock starts at delivery. Time is a parameter.
 */
import { SETTINGS, type SettingKey, type TimeRange } from "@my-wife/contracts";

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
 * The deadline, `deadline` when asked outside the user's quiet hours. One asked in them is
 * delivered when they end, so it runs `windowMs` from then, whatever `deadline` says.
 */
export function questionDeadline(
  settings: Partial<Record<SettingKey, unknown>>,
  askedAt: Date,
  deadline: Date,
  windowMs: number,
): Date {
  const quiet = SETTINGS["notify.quiet_hours"].schema.safeParse(settings["notify.quiet_hours"]);
  const end = quietEndAfter(
    askedAt,
    quiet.success ? quiet.data : SETTINGS["notify.quiet_hours"].default,
    timeZoneOf(settings["calendar.time_zone"]),
  );
  return end ? new Date(end.getTime() + windowMs) : deadline;
}

function timeZoneOf(value: unknown): string {
  if (typeof value === "string") {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return value;
    } catch {
      // An unknown zone falls back to the default.
    }
  }
  return SETTINGS["calendar.time_zone"].default;
}
