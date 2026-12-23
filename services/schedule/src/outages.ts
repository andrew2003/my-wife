/**
 * Stretches in which the service was not running (last heartbeat to the next start, or to the
 * resume of a stalled process). Nothing that rests on a missing or late action is blamed on a
 * window that overlaps one (spec 12, spec 21 section 5: a platform outage is never the user's
 * fault).
 */
export interface Outage {
  from: Date;
  to: Date;
}

export const overlapsOutage = (
  outages: readonly Outage[] | undefined,
  fromMs: number,
  toMs: number,
): boolean => !!outages?.some((o) => o.from.getTime() <= toMs && o.to.getTime() >= fromMs);

/** What a fault rule needs to waive and to say so. */
export interface OutageDeps {
  outages?: readonly Outage[];
  /** Brings `outages` up to date before a fault is decided. */
  observeStall?: () => void;
  /** Told of every fault that was not raised because of an outage. */
  onOutageWaiver?: (userId: string, routineId: string, date: string) => void;
}

/** True when the fault of this window must not be raised; reports it. */
export function waivedByOutage(
  deps: OutageDeps,
  userId: string,
  routineId: string,
  date: string,
  fromMs: number,
  deadlineMs: number,
): boolean {
  deps.observeStall?.();
  if (!overlapsOutage(deps.outages, fromMs, deadlineMs)) return false;
  deps.onOutageWaiver?.(userId, routineId, date);
  return true;
}
