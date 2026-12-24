/**
 * The sick, travel and holiday periods of a user, learned from `special_mode.started` (MW-644). A
 * week that overlaps one is neutral in the history: neither clean nor not (docs/decisions.md).
 * `special_mode.ended` only announces that a window passed, so it changes nothing here.
 */
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";

/** UTC instants; `to` is exclusive. */
export interface SpecialPeriod {
  id: string;
  from: string;
  to: string;
}

export interface SpecialPeriodStore {
  /** A repeat of the same id changes nothing. */
  save(userId: string, period: SpecialPeriod): Promise<void>;
  list(userId: string): Promise<SpecialPeriod[]>;
}

export class MemorySpecialPeriodStore implements SpecialPeriodStore {
  private readonly byUser = new Map<string, Map<string, SpecialPeriod>>();

  async save(userId: string, period: SpecialPeriod) {
    const periods = this.byUser.get(userId) ?? new Map<string, SpecialPeriod>();
    if (!periods.has(period.id)) periods.set(period.id, { ...period });
    this.byUser.set(userId, periods);
  }

  async list(userId: string) {
    return [...(this.byUser.get(userId)?.values() ?? [])];
  }
}

/**
 * Pure: whether a period covers any instant from `from` up to, not including, `to`. Instants, not
 * local days: a week keeps its boundaries when the user later changes time zone.
 */
export function overlapsSpecialPeriod(
  periods: readonly SpecialPeriod[],
  from: string,
  to: string,
): boolean {
  return periods.some(
    (p) => Date.parse(p.from) < Date.parse(to) && Date.parse(p.to) > Date.parse(from),
  );
}

export function createSpecialModeStartedHandler(store: SpecialPeriodStore) {
  return async (event: EventEnvelope): Promise<void> => {
    if (event.type !== "special_mode.started") return;
    const p = event.payload as EventPayload<"special_mode.started">;
    await store.save(event.userId, { id: p.periodId, from: p.from, to: p.to });
  };
}
