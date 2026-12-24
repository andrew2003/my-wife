/**
 * The deadline of a question asked in quiet hours (#1669). `notify` holds it until they end
 * (spec 31 section 1) and the expiry clock starts at delivery. Time is a parameter.
 */
import type { TimeRange } from "@my-wife/contracts";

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
 * Pure: the deadline of a question that stays open for `windowMs` once it is seen: at once when
 * asked outside quiet hours, otherwise when they end.
 */
export function questionDeadline(
  askedAt: Date,
  windowMs: number,
  quietHours: TimeRange,
  timeZone: string,
): Date {
  const seenAt = quietEndAfter(askedAt, quietHours, timeZone) ?? askedAt;
  return new Date(seenAt.getTime() + windowMs);
}
