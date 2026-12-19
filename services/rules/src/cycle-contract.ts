import type { ContractStatus } from "@my-wife/contracts";
import { localMidnight } from "./rule-change";
import { isPlaceholderSummary, type CommitmentContract, type ContractStore } from "./contract";
import type { Awaitable } from "./keyed-queue";
import type { SignedPenaltyTerms } from "./weekly-penalty";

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
export type CycleContractView = ContractStatus;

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
  latest(userId: string): Awaitable<OpenedCycle | undefined>;
  /** Every opened cycle of the user, oldest first day first. */
  history(userId: string): Awaitable<readonly OpenedCycle[]>;
  /** Keeps one cycle per first day: the first one seen wins. */
  save(userId: string, cycle: OpenedCycle): Awaitable<void>;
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
  readSettings: (
    userId: string,
  ) => { cycleWeeks: number; timeZone: string } | Promise<{ cycleWeeks: number; timeZone: string }>;
};

export function createCycleContractService(deps: CycleContractServiceDeps) {
  return {
    /**
     * `cycle.opened`: the newest cycle wins; redelivery, late older cycles and a different
     * cycle id on the same first day (the first one seen wins) change nothing.
     */
    async onCycleOpened(userId: string, cycle: OpenedCycle) {
      // A late older cycle only joins the history; `latest` stays the newest one.
      await deps.store.save(userId, cycle);
    },
    async status(userId: string, now: Date): Promise<CycleContractView | undefined> {
      const cycle = await deps.store.latest(userId);
      if (!cycle) return undefined;
      const { cycleWeeks, timeZone } = await deps.readSettings(userId);
      const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
      const base = {
        cycleId: cycle.cycleId,
        ...evaluateCycleContract(
          { cycle, signed: contract !== undefined, cycleWeeks, timeZone },
          now,
        ),
      };
      if (!contract) return { ...base, state: "unsigned", contractId: null };
      const { thresholds, weeklyCapVnd, penaltySavingsUnlock } = contract.summary;
      return {
        ...base,
        state: "signed",
        contractId: contract.id,
        signedAt: contract.signedAt,
        thresholds,
        weeklyCapVnd,
        penaltySavingsUnlock,
      };
    },
    /**
     * Whether a signed contract still locks the rewards and penalties (spec 12 section 6): that
     * of the newest opened cycle until its last week has closed, or one signed last for a cycle
     * that has not opened yet. A placeholder contract records nothing and locks nothing.
     */
    async signedRulesLocked(userId: string, now: Date): Promise<boolean> {
      const cycles = await deps.store.history(userId);
      const signed = (contract: CommitmentContract | undefined) =>
        contract !== undefined && !isPlaceholderSummary(contract.summary);
      const newest = await deps.contracts.newestSigned(userId);
      if (signed(newest) && !cycles.some((c) => c.cycleId === newest!.cycleId)) return true;
      const cycle = cycles.at(-1);
      if (!cycle || !signed(await deps.contracts.findSigned(userId, cycle.cycleId))) return false;
      const { cycleWeeks, timeZone } = await deps.readSettings(userId);
      // `schedule` closes a week at UTC midnight; east of UTC that is after the local end.
      const lastWeekClose = Date.parse(cycle.firstDay) + cycleWeeks * 7 * 24 * 3_600_000;
      const localEnd = nextCycleStart(cycle.firstDay, cycleWeeks, timeZone).getTime();
      return now.getTime() < Math.max(localEnd, lastWeekClose);
    },
    /**
     * Contract in force at `at`: that of the last cycle started by then (local midnight of its
     * first day), or of the first cycle before any has started. Null when that contract was not
     * signed by `at`, so a late report records what an on-time one would have.
     */
    async contractIdAt(userId: string, at: Date): Promise<string | null> {
      const cycles = await deps.store.history(userId);
      const { timeZone } = await deps.readSettings(userId);
      const cycle =
        cycles
          .filter((c) => localMidnight(c.firstDay, timeZone, 0).getTime() <= at.getTime())
          .at(-1) ?? cycles[0];
      if (!cycle) return null;
      const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
      return contract && Date.parse(contract.signedAt) <= at.getTime() ? contract.id : null;
    },
    /**
     * Tiers and weekly cap signed for a week (spec 12 section 6): those of the newest cycle
     * started by the week's first day that was signed before the week ended. A cycle not signed
     * yet leaves the previous signed values in force. When no started cycle has any, a cycle
     * starting inside the week supplies them. Undefined when nothing was ever recorded.
     */
    async signedPenaltyTerms(
      userId: string,
      week: { firstDay: string; end: Date },
    ): Promise<SignedPenaltyTerms | undefined> {
      const cycles = await deps.store.history(userId);
      const nextWeek = new Date(Date.parse(week.firstDay) + 7 * 24 * 3_600_000)
        .toISOString()
        .slice(0, 10);
      const started = cycles.filter((c) => c.firstDay <= week.firstDay).reverse();
      const inside = cycles.filter((c) => c.firstDay > week.firstDay && c.firstDay < nextWeek);
      for (const cycle of [...started, ...inside]) {
        const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
        if (!contract || Date.parse(contract.signedAt) >= week.end.getTime()) continue;
        if (isPlaceholderSummary(contract.summary)) continue;
        const { thresholds, weeklyCapVnd } = contract.summary;
        return { thresholds, weeklyCapVnd, contractId: contract.id };
      }
      return undefined;
    },
    /**
     * Instant the user signed their first contract (the earliest across all cycles); undefined
     * while none is signed. A withdrawal before it is not penalised (spec 12 section 4).
     */
    async firstSignedAt(userId: string): Promise<Date | undefined> {
      let first: number | undefined;
      for (const cycle of await deps.store.history(userId)) {
        const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
        const at = contract ? Date.parse(contract.signedAt) : Number.NaN;
        if (!Number.isNaN(at) && (first === undefined || at < first)) first = at;
      }
      return first === undefined ? undefined : new Date(first);
    },
    /** Instant until which loosening is locked for the user, if a cycle is open. */
    async looseningLockedUntil(userId: string, now: Date): Promise<string | undefined> {
      return (await this.status(userId, now))?.looseningLockedUntil ?? undefined;
    },
  };
}
