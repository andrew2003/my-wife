/**
 * Reads the weekly results of `rules` for the history (ADR 0098): the fault points of a week and
 * the fault-tier penalty issued for it. The read is internal REST; the web never joins services.
 */

/** One week as `rules` stored it; `firstDay` is the first day of the week (`YYYY-MM-DD`). */
export interface WeekFault {
  firstDay: string;
  points: number;
  penaltyVnd: number;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/**
 * Creates the reader. It throws when `rules` is unreachable or answers something unexpected, so
 * the history is never shown with a zero in place of an unknown value.
 */
export function createWeekFaultReader(opts: {
  rulesUrl: string | (() => string);
  fetchFn?: typeof fetch;
}): (userId: string) => Promise<WeekFault[]> {
  const doFetch = opts.fetchFn ?? fetch;
  return async (userId) => {
    const base = typeof opts.rulesUrl === "function" ? opts.rulesUrl() : opts.rulesUrl;
    const res = await doFetch(`${base}/weekly-penalties`, { headers: { "x-user-id": userId } });
    if (!res.ok) throw new Error(`rules answered ${res.status}`);
    const body = (await res.json()) as { ok?: boolean; data?: { weeks?: unknown } };
    const weeks = body.ok ? body.data?.weeks : undefined;
    if (!Array.isArray(weeks)) throw new Error("rules answered an unexpected body");
    return weeks.map((w: { firstDay?: unknown; points?: unknown; issuedVnd?: unknown }) => {
      if (typeof w.firstDay !== "string" || !isCount(w.points) || !isCount(w.issuedVnd)) {
        throw new Error("rules answered an unexpected week");
      }
      return { firstDay: w.firstDay, points: w.points, penaltyVnd: w.issuedVnd };
    });
  };
}
