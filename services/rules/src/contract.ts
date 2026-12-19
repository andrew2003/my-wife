import { randomUUID } from "node:crypto";
import {
  EVENT_SCHEMA_VERSION,
  type CommitmentContractSchema,
  type EventEnvelope,
  type EventPayload,
  type SETTINGS,
} from "@my-wife/contracts";
import type { Awaitable } from "./keyed-queue";

export type CommitmentContract = (typeof CommitmentContractSchema)["_output"];
export type ContractSummary = CommitmentContract["summary"];

/**
 * What a signed cycle is computed with beyond the contract summary: the rewards and penalties
 * settings in force at signing and the cycle length. Internal to `rules`.
 */
export type SignedTerms = {
  cycleWeeks: number;
  needMode: (typeof SETTINGS)["penalty.need_overspend_mode"]["default"];
  overspendPercent: number;
  wantDeductionOrder: readonly string[];
  withdrawalExtraPercent: number;
  cleanStreakDays: number;
  unlockAmountVnd: number;
};

type StoredContract = {
  userId: string;
  contract: CommitmentContract;
  terms?: SignedTerms;
  /** Set once contract.signed was published; null means the event is still owed. */
  eventPublishedAt: string | null;
  /** True while one caller is publishing; guards against a concurrent second publish. */
  eventClaimed: boolean;
};

export interface ContractStore {
  findSigned(userId: string, cycleId: string): Awaitable<CommitmentContract | undefined>;
  /** The contract the user signed last, whatever its cycle. */
  newestSigned(userId: string): Awaitable<CommitmentContract | undefined>;
  /** Every signed contract of the user, whether or not its cycle has opened. */
  allSigned(userId: string): Awaitable<readonly CommitmentContract[]>;
  /** Atomically claims the owed event of the contract; undefined if none is owed or it is claimed. */
  claimOwedEvent(userId: string, cycleId: string): Awaitable<CommitmentContract | undefined>;
  releaseEventClaim(userId: string, contractId: string): Awaitable<void>;
  latestVersion(userId: string, cycleId: string): Awaitable<number>;
  /** Inserts unless the cycle already has this version; returns whether it did. */
  save(userId: string, contract: CommitmentContract, terms?: SignedTerms): Awaitable<boolean>;
  /** Terms of the cycle's signed contract; undefined when none were recorded. */
  findTerms(userId: string, cycleId: string): Awaitable<SignedTerms | undefined>;
  markEventPublished(userId: string, contractId: string, at: string): Awaitable<void>;
}

export function newestOf(contracts: readonly CommitmentContract[]): CommitmentContract | undefined {
  return [...contracts].sort((a, b) => Date.parse(b.signedAt) - Date.parse(a.signedAt))[0];
}

/** Signed contracts are immutable: the store has no update, only save and a publish marker. */
export class InMemoryContractStore implements ContractStore {
  private readonly rows: StoredContract[] = [];

  findSigned(userId: string, cycleId: string) {
    return this.latest(userId, cycleId)?.contract;
  }
  newestSigned(userId: string) {
    return newestOf(this.allSigned(userId));
  }
  allSigned(userId: string) {
    return this.rows.filter((r) => r.userId === userId).map((r) => r.contract);
  }
  // Synchronous check-and-set: no await between the test and the write.
  claimOwedEvent(userId: string, cycleId: string) {
    const row = this.latest(userId, cycleId);
    if (!row || row.eventPublishedAt !== null || row.eventClaimed) return undefined;
    row.eventClaimed = true;
    return row.contract;
  }
  releaseEventClaim(_userId: string, contractId: string) {
    const row = this.rows.find((r) => r.contract.id === contractId);
    if (row) row.eventClaimed = false;
  }
  latestVersion(userId: string, cycleId: string) {
    return this.latest(userId, cycleId)?.contract.version ?? 0;
  }
  findTerms(userId: string, cycleId: string) {
    return this.latest(userId, cycleId)?.terms;
  }
  save(userId: string, contract: CommitmentContract, terms?: SignedTerms) {
    if (this.latestVersion(userId, contract.cycleId) >= contract.version) return false;
    this.rows.push({
      userId,
      contract: Object.freeze(contract),
      terms: terms && Object.freeze({ ...terms }),
      eventPublishedAt: null,
      eventClaimed: false,
    });
    return true;
  }
  markEventPublished(_userId: string, contractId: string, at: string) {
    const row = this.rows.find((r) => r.contract.id === contractId);
    if (row) row.eventPublishedAt = at;
  }
  private latest(userId: string, cycleId: string) {
    return this.rows
      .filter((r) => r.userId === userId && r.contract.cycleId === cycleId)
      .sort((a, b) => b.contract.version - a.contract.version)[0];
  }
}

/** A summary with nothing recorded; readers show "not recorded" for its empty parts. */
export function stubContractSummary(): ContractSummary {
  return {
    budgetRules: {},
    supervisionWindows: [],
    thresholds: [],
    weeklyCapVnd: 0,
    commitRoutines: [],
    penaltySavingsUnlock: { kind: "goal", value: "stub" },
  };
}

/**
 * Pure: whether the summary is the placeholder stored before signing recorded real values. Its
 * empty tiers and zero cap were never agreed to, so they are not penalty terms.
 */
export function isPlaceholderSummary(summary: ContractSummary): boolean {
  const unlock = summary.penaltySavingsUnlock;
  return (
    summary.thresholds.length === 0 &&
    summary.weeklyCapVnd === 0 &&
    unlock.kind === "goal" &&
    unlock.value === "stub"
  );
}

export type ContractSettings = {
  thresholds: ContractSummary["thresholds"];
  weeklyCapVnd: number;
  /** The `contract.penalty_savings_unlock` setting. */
  unlock: (typeof SETTINGS)["contract.penalty_savings_unlock"]["default"];
};

/**
 * Pure: the values in force at signing, copied so that nothing changed later reaches the signed
 * summary. The default unlock (end of the first cycle after the trial) is the date `budget`
 * holds; without one the condition stays unrecorded.
 */
export function buildContractSummary(input: {
  settings: ContractSettings;
  defaultUnlock?: ContractSummary["penaltySavingsUnlock"];
}): ContractSummary {
  const { thresholds, weeklyCapVnd, unlock } = input.settings;
  const empty = stubContractSummary();
  const chosen: ContractSummary["penaltySavingsUnlock"] =
    typeof unlock === "string"
      ? (input.defaultUnlock ?? empty.penaltySavingsUnlock)
      : "date" in unlock
        ? { kind: "maturity_date", value: unlock.date }
        : { kind: "goal", value: String(unlock.goalAmountVnd) };
  return {
    ...empty,
    thresholds: thresholds.map((tier) => ({ ...tier })),
    weeklyCapVnd,
    penaltySavingsUnlock: { ...chosen },
  };
}

/** Why a cycle must not be signed, with the status to answer (ADR 0129). */
export type SigningRefusal = {
  status: number;
  code: string;
  details?: Record<string, unknown>;
};

/** `budget` checks and locks a plan before its contract is stored. */
export type SigningGate = {
  /** A failed read throws: nothing is signed unchecked. */
  begin(userId: string, cycleId: string): Promise<SigningRefusal | undefined>;
  /** `contract` is undefined when nothing was stored. */
  end(
    userId: string,
    cycleId: string,
    contract: { id: string; signedAt: string } | undefined,
  ): Promise<void>;
};

export class SigningRefusedError extends Error {
  constructor(readonly refusal: SigningRefusal) {
    super(refusal.code);
  }
}

export type ContractServiceDeps = {
  store: ContractStore;
  publish?: (event: EventEnvelope) => void | Promise<void>;
  now: () => Date;
  newId?: () => string;
  /** A failed read throws: a signed contract is immutable, so nothing is stored on a guess. */
  buildSummary?: (userId: string, cycleId: string) => Awaitable<ContractSummary>;
  /** A failed read throws, as for the summary. */
  buildTerms?: (userId: string, cycleId: string) => Awaitable<SignedTerms>;
  onPublishError?: (err: unknown) => void;
  gate?: SigningGate;
  onGateError?: (err: unknown) => void;
};

export function createContractService(deps: ContractServiceDeps) {
  const newId = deps.newId ?? randomUUID;
  const buildSummary = deps.buildSummary ?? stubContractSummary;

  async function emit(userId: string, contract: CommitmentContract): Promise<void> {
    const payload: EventPayload<"contract.signed"> = {
      contractId: contract.id,
      cycleId: contract.cycleId,
      version: contract.version,
    };
    try {
      await deps.publish?.({
        id: newId(),
        type: "contract.signed",
        userId,
        occurredAt: deps.now().toISOString(),
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload,
      } as EventEnvelope);
      await deps.store.markEventPublished(userId, contract.id, deps.now().toISOString());
    } catch (err) {
      await deps.store.releaseEventClaim(userId, contract.id);
      deps.onPublishError?.(err);
    }
  }

  /** The signature stands without this report: `contract.signed` carries it as well. */
  async function report(userId: string, cycleId: string, contract?: CommitmentContract) {
    try {
      await deps.gate?.end(
        userId,
        cycleId,
        contract && { id: contract.id, signedAt: contract.signedAt },
      );
    } catch (err) {
      deps.onGateError?.(err);
    }
  }

  /** Stores the contract unless another request stored one meanwhile (undefined then). */
  async function store(userId: string, cycleId: string): Promise<CommitmentContract | undefined> {
    const contract: CommitmentContract = {
      id: newId(),
      cycleId,
      version: (await deps.store.latestVersion(userId, cycleId)) + 1,
      signedAt: deps.now().toISOString(),
      summary: await buildSummary(userId, cycleId),
    };
    const terms = await deps.buildTerms?.(userId, cycleId);
    return (await deps.store.save(userId, contract, terms)) ? contract : undefined;
  }

  async function sign(
    userId: string,
    cycleId: string,
  ): Promise<{ contract: CommitmentContract; alreadySigned: boolean }> {
    const existing = await deps.store.findSigned(userId, cycleId);
    if (existing) {
      await report(userId, cycleId, existing);
      const owed = await deps.store.claimOwedEvent(userId, cycleId);
      if (owed) await emit(userId, owed);
      return { contract: existing, alreadySigned: true };
    }
    const refusal = await deps.gate?.begin(userId, cycleId);
    if (refusal) throw new SigningRefusedError(refusal);
    let contract: CommitmentContract | undefined;
    try {
      contract = await store(userId, cycleId);
    } finally {
      await report(userId, cycleId, contract);
    }
    // Another request signed meanwhile: answer with its contract.
    if (!contract) return sign(userId, cycleId);
    const claimed = await deps.store.claimOwedEvent(userId, cycleId);
    if (claimed) await emit(userId, claimed);
    return { contract, alreadySigned: false };
  }

  return {
    /** Signs the cycle's contract once; a repeat call returns it and emits nothing new. */
    sign,
  };
}
