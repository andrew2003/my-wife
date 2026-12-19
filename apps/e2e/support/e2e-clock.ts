/** The server's user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 3_600_000;
/** Local time of day the server clock starts at: every run sees the same morning. */
const START_MINUTES = 9 * 60 + 35;
const DAY_MS = 86_400_000;

/**
 * Instant the end-to-end server clock starts at (`DEMO_CLOCK_START`): 09:35 on the local day of
 * `now`, so the server's "today" matches the browser's. The UTC date of the result is that day.
 */
export function e2eClockStart(now: Date): string {
  const localDays = Math.floor((now.getTime() + ZONE_OFFSET_MS) / DAY_MS);
  return new Date(localDays * DAY_MS + START_MINUTES * 60_000 - ZONE_OFFSET_MS).toISOString();
}
