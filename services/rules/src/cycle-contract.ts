import type { ContractStatus } from "@my-wife/contracts";
import { localMidnight } from "./rule-change";
import {
  isPlaceholderSummary,
  newestOf,
  type CommitmentContract,
  type ContractStore,
  type SignedTerms,
} from "./contract";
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
  /** `budget` closed the cycle. */
  markClosed(userId: string, cycleId: string): Awaitable<void>;
  isClosed(userId: string, cycleId: string): Awaitable<boolean>;
}

export class InMemoryCycleContractStore implements CycleContractStore {
  private readonly rows = new Map<string, OpenedCycle[]>();
  private readonly closed = new Set<string>();
  markClosed(userId: string, cycleId: string) {
    this.closed.add(JSON.stringify([userId, cycleId]));
  }
  isClosed(userId: string, cycleId: string) {
    return this.closed.has(JSON.stringify([userId, cycleId]));
  }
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

/** The calendar day `days` after `day`, both `YYYY-MM-DD`. */
function addDays(day: string, days: number): string {
  return new Date(Date.parse(day) + days * 24 * 3_600_000).toISOString().slice(0, 10);
}

export function createCycleContractService(deps: CycleContractServiceDeps) {
  /**
   * The signed contract of a week no opened cycle covers (none has started by its first day, or
   * the last started one is over): the one signed last before the week ended, when its cycle is
   * not one already started. A cycle opened later does not change the answer.
   */
  async function unopenedContractOfWeek(
    userId: string,
    week: { firstDay: string; end: Date },
  ): Promise<CommitmentContract | undefined> {
    const started = (await deps.store.history(userId)).filter((c) => c.firstDay <= week.firstDay);
    const last = started.at(-1);
    if (last) {
      const weeks =
        (await deps.contracts.findTerms(userId, last.cycleId))?.cycleWeeks ??
        (await deps.readSettings(userId)).cycleWeeks;
      if (week.firstDay < addDays(last.firstDay, weeks * 7)) return undefined;
    }
    const contract = newestOf(
      (await deps.contracts.allSigned(userId)).filter(
        (c) => Date.parse(c.signedAt) < week.end.getTime(),
      ),
    );
    return started.some((c) => c.cycleId === contract?.cycleId) ? undefined : contract;
  }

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
    /** `cycle.closed`: nothing of the cycle is computed any more. */
    async onCycleClosed(userId: string, cycleId: string) {
      await deps.store.markClosed(userId, cycleId);
    },
    /**
     * Whether a signed contract still locks the rewards and penalties (spec 12 section 6): that
     * of the newest opened cycle until `budget` has closed it, or one signed last for a cycle
     * that has not opened yet. A placeholder contract records nothing and locks nothing. Neither
     * the clock nor the current cycle length plays a part.
     */
    async signedRulesLocked(userId: string): Promise<boolean> {
      const cycles = await deps.store.history(userId);
      const holds = async (contract: CommitmentContract | undefined) =>
        contract !== undefined &&
        !isPlaceholderSummary(contract.summary) &&
        !(await deps.store.isClosed(userId, contract.cycleId));
      const newest = await deps.contracts.newestSigned(userId);
      if (!cycles.some((c) => c.cycleId === newest?.cycleId) && (await holds(newest))) return true;
      const cycle = cycles.at(-1);
      return cycle !== undefined && holds(await deps.contracts.findSigned(userId, cycle.cycleId));
    },
    /** Terms of the named cycle, when it was signed. */
    async signedTermsOfCycle(userId: string, cycleId: string): Promise<SignedTerms | undefined> {
      return deps.contracts.findTerms(userId, cycleId);
    },
    /**
     * Terms in force at `at`: those of the last cycle started by then (or of the first one before
     * any has started), signed by `at` and not yet past its recorded length.
     */
    async signedTermsAt(userId: string, at: Date): Promise<SignedTerms | undefined> {
      const cycles = await deps.store.history(userId);
      const { timeZone } = await deps.readSettings(userId);
      const cycle =
        cycles
          .filter((c) => localMidnight(c.firstDay, timeZone, 0).getTime() <= at.getTime())
          .at(-1) ?? cycles[0];
      if (!cycle) return undefined;
      const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
      if (!contract || Date.parse(contract.signedAt) > at.getTime()) return undefined;
      const terms = await deps.contracts.findTerms(userId, cycle.cycleId);
      if (!terms) return undefined;
      const end = nextCycleStart(cycle.firstDay, terms.cycleWeeks, timeZone);
      return at.getTime() < end.getTime() ? terms : undefined;
    },
    /**
     * Terms of the cycle a week belongs to: the last one started by the week's first day, or one
     * starting inside the week when none has. Signed before the week ended, and the week within
     * the recorded length. A week no opened cycle covers takes the terms of the signed contract
     * still to open, when there is one.
     */
    async signedTermsOfWeek(
      userId: string,
      week: { firstDay: string; end: Date },
    ): Promise<SignedTerms | undefined> {
      const unopened = await unopenedContractOfWeek(userId, week);
      if (unopened) return deps.contracts.findTerms(userId, unopened.cycleId);
      const cycles = await deps.store.history(userId);
      const cycle =
        cycles.filter((c) => c.firstDay <= week.firstDay).at(-1) ??
        cycles.find((c) => c.firstDay < addDays(week.firstDay, 7));
      if (!cycle) return undefined;
      const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
      if (!contract || Date.parse(contract.signedAt) >= week.end.getTime()) return undefined;
      const terms = await deps.contracts.findTerms(userId, cycle.cycleId);
      if (!terms || week.firstDay >= addDays(cycle.firstDay, terms.cycleWeeks * 7))
        return undefined;
      return terms;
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
     * starting inside the week supplies them. A week no opened cycle covers takes the signed
     * contract still to open before any of those. Undefined when nothing was ever recorded.
     */
    async signedPenaltyTerms(
      userId: string,
      week: { firstDay: string; end: Date },
    ): Promise<SignedPenaltyTerms | undefined> {
      const termsOf = (contract: CommitmentContract) => {
        const { thresholds, weeklyCapVnd } = contract.summary;
        return { thresholds, weeklyCapVnd, contractId: contract.id };
      };
      const unopened = await unopenedContractOfWeek(userId, week);
      if (unopened && !isPlaceholderSummary(unopened.summary)) return termsOf(unopened);
      const cycles = await deps.store.history(userId);
      const nextWeek = addDays(week.firstDay, 7);
      const started = cycles.filter((c) => c.firstDay <= week.firstDay).reverse();
      const inside = cycles.filter((c) => c.firstDay > week.firstDay && c.firstDay < nextWeek);
      for (const cycle of [...started, ...inside]) {
        const contract = await deps.contracts.findSigned(userId, cycle.cycleId);
        if (!contract || Date.parse(contract.signedAt) >= week.end.getTime()) continue;
        if (isPlaceholderSummary(contract.summary)) continue;
        return termsOf(contract);
      }
      return undefined;
    },
    /**
     * Contract in force at `at` when no opened cycle covers that instant (none has started yet, or
     * the last started one is over): the one signed last by `at`, whose `cycle.opened` may still
     * be to come. Undefined inside a cycle, and when the newest signature is that of a cycle
     * already started; `signedTermsAt` and `contractIdAt` answer then. A cycle opened later starts
     * after `at`, so a late report gets the same answer as an on-time one.
     */
    async signedOutsideCyclesAt(
      userId: string,
      at: Date,
    ): Promise<{ contractId: string; terms: SignedTerms | undefined } | undefined> {
      const { cycleWeeks, timeZone } = await deps.readSettings(userId);
      const startedCycles = (await deps.store.history(userId)).filter(
        (c) => localMidnight(c.firstDay, timeZone, 0).getTime() <= at.getTime(),
      );
      const started = startedCycles.at(-1);
      if (started) {
        const terms = await deps.contracts.findTerms(userId, started.cycleId);
        const end = nextCycleStart(started.firstDay, terms?.cycleWeeks ?? cycleWeeks, timeZone);
        if (at.getTime() < end.getTime()) return undefined;
      }
      const contract = newestOf(
        (await deps.contracts.allSigned(userId)).filter(
          (c) => Date.parse(c.signedAt) <= at.getTime(),
        ),
      );
      if (!contract || startedCycles.some((c) => c.cycleId === contract.cycleId)) return undefined;
      return {
        contractId: contract.id,
        terms: await deps.contracts.findTerms(userId, contract.cycleId),
      };
    },
    /**
     * Instant the user signed their first contract (the earliest across all cycles); undefined
     * while none is signed. A withdrawal before it is not penalised (spec 12 section 4).
     */
    async firstSignedAt(userId: string): Promise<Date | undefined> {
      const times = (await deps.contracts.allSigned(userId))
        .map((c) => Date.parse(c.signedAt))
        .filter((t) => !Number.isNaN(t));
      return times.length === 0 ? undefined : new Date(Math.min(...times));
    },
    /** Instant until which loosening is locked for the user, if a cycle is open. */
    async looseningLockedUntil(userId: string, now: Date): Promise<string | undefined> {
      return (await this.status(userId, now))?.looseningLockedUntil ?? undefined;
    },
  };
}
