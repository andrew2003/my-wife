import { localMidnight } from "./rule-change";
import type { ContractStore } from "./contract";

export type OpenedCycle = {
  cycleId: string;
  /** Local calendar day the cycle starts on (`YYYY-MM-DD`). */
  firstDay: string;
};

export type CycleContractStatus = {
  /** True while the open cycle has no signed contract: the user must (re-)sign. */
  contractRequired: boolean;
  /** Loosening cannot take effect before this instant; null once the cycle is over. */
  looseningLockedUntil: string | null;
};

/** The status as served: the signed contract's id is attached to the cycle. */
export type CycleContractView = CycleContractStatus & {
  cycleId: string;
  /** Id of the signed contract for this cycle; null until it is signed. */
  contractId: string | null;
};

/** Start of the cycle after the one that began on `firstDay`, at local midnight. */
export function nextCycleStart(firstDay: string, cycleWeeks: number, timeZone: string): Date {
  return localMidnight(firstDay, timeZone, cycleWeeks * 7);
}

/**
 * Pure decision for an opened cycle: a contract is required until one is signed for this
 * cycle, and loosening stays locked until the next cycle starts.
 */
export function evaluateCycleContract(
  input: { cycle: OpenedCycle; signed: boolean; cycleWeeks: number; timeZone: string },
  now: Date,
): CycleContractStatus {
  const end = nextCycleStart(input.cycle.firstDay, input.cycleWeeks, input.timeZone);
  const open = now.getTime() < end.getTime();
  return {
    // Once the cycle is over nothing is owed for it; the next cycle.opened brings its own.
    contractRequired: open && !input.signed,
    looseningLockedUntil: open ? end.toISOString() : null,
  };
}

export interface CycleContractStore {
  latest(userId: string): OpenedCycle | undefined;
  /** Every opened cycle of the user, oldest first day first. */
  history(userId: string): readonly OpenedCycle[];
  /** Keeps one cycle per first day: the first one seen wins. */
  save(userId: string, cycle: OpenedCycle): void;
}

export class InMemoryCycleContractStore implements CycleContractStore {
  private readonly rows = new Map<string, OpenedCycle[]>();
  latest(userId: string) {
    return this.rows.get(userId)?.at(-1);
  }
  history(userId: string) {
    return this.rows.get(userId) ?? [];
  }
  save(userId: string, cycle: OpenedCycle) {
    const list = this.rows.get(userId) ?? [];
    if (list.some((c) => c.firstDay === cycle.firstDay)) return;
    const next = [...list, Object.freeze({ ...cycle })];
    this.rows.set(
      userId,
      next.sort((a, b) => a.firstDay.localeCompare(b.firstDay)),
    );
  }
}

export type CycleContractServiceDeps = {
  store: CycleContractStore;
  contracts: ContractStore;
  /** Per-user `budget.cycle_weeks` and `calendar.time_zone`; defaults come from the registry. */
  readSettings: (userId: string) => { cycleWeeks: number; timeZone: string };
};

export function createCycleContractService(deps: CycleContractServiceDeps) {
  return {
    /**
     * `cycle.opened`: the newest cycle wins; redelivery, late older cycles and a different
     * cycle id on the same first day (the first one seen wins) change nothing.
     */
    onCycleOpened(userId: string, cycle: OpenedCycle) {
      // A late older cycle only joins the history; `latest` stays the newest one.
      deps.store.save(userId, cycle);
    },
    status(userId: string, now: Date): CycleContractView | undefined {
      const cycle = deps.store.latest(userId);
      if (!cycle) return undefined;
      const { cycleWeeks, timeZone } = deps.readSettings(userId);
      const contract = deps.contracts.findSigned(userId, cycle.cycleId);
      const signed = contract !== undefined;
      return {
        cycleId: cycle.cycleId,
        contractId: contract?.id ?? null,
        ...evaluateCycleContract({ cycle, signed, cycleWeeks, timeZone }, now),
      };
    },
    /**
     * Contract in force at `at`: that of the last cycle started by then (local midnight of its
     * first day), or null when that cycle was not signed. Before the first cycle starts, its
     * contract applies from the moment it was signed.
     */
    contractIdAt(userId: string, at: Date): string | null {
      const cycles = deps.store.history(userId);
      const { timeZone } = deps.readSettings(userId);
      const started = cycles
        .filter((c) => localMidnight(c.firstDay, timeZone, 0).getTime() <= at.getTime())
        .at(-1);
      const cycle = started ?? cycles[0];
      if (!cycle) return null;
      const contract = deps.contracts.findSigned(userId, cycle.cycleId);
      if (!contract) return null;
      if (!started && Date.parse(contract.signedAt) > at.getTime()) return null;
      return contract.id;
    },
    /** Instant until which loosening is locked for the user, if a cycle is open. */
    looseningLockedUntil(userId: string, now: Date): string | undefined {
      return this.status(userId, now)?.looseningLockedUntil ?? undefined;
    },
  };
}
