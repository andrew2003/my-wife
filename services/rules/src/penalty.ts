import { randomUUID } from "node:crypto";
import {
  EVENT_SCHEMA_VERSION,
  SETTINGS,
  type EventEnvelope,
  type EventPayload,
} from "@my-wife/contracts";
import type { ContractStore, SignedTerms } from "./contract";
import { createKeyedQueue, type Awaitable } from "./keyed-queue";
import {
  allocatePenaltySource,
  computeWithdrawalPenalty,
  DEFAULT_WITHDRAWAL_SETTINGS,
  type PenaltyDebtStore,
  type WantLimit,
} from "./penalty-source";
import type { SettlementLine, TrialStore } from "./trial";

const DAY_MS = 86_400_000;

/**
 * Days between issuing a penalty and its due date. The settings registry has no key for
 * it yet (see docs/decisions.md), so it is an injectable service option, not a literal.
 */
export const DEFAULT_PENALTY_DUE_DAYS = 7;

export type NeedOverspendMode = "warn_only" | "penalize";

/** Overspend penalty settings of one user; defaults come from the registry. */
export type PenaltySettings = {
  needMode: NeedOverspendMode;
  overspendPercent: number;
  /** `penalty.want_deduction_order`; empty means the order of the want list. */
  wantDeductionOrder?: readonly string[];
  /** `penalty.withdrawal_extra_percent`. */
  withdrawalExtraPercent?: number;
  /**
   * `penalty.payment_grace_days`: how long after a raise a transfer that only covers the
   * amount owed before it still settles the entry.
   */
  paymentGraceDays?: number;
};

export const DEFAULT_PENALTY_SETTINGS: PenaltySettings = {
  needMode: SETTINGS["penalty.need_overspend_mode"].default,
  overspendPercent: SETTINGS["penalty.overspend_percent"].default,
  wantDeductionOrder: SETTINGS["penalty.want_deduction_order"].default,
  withdrawalExtraPercent: SETTINGS["penalty.withdrawal_extra_percent"].default,
  paymentGraceDays: SETTINGS["penalty.payment_grace_days"].default,
};

export type OverspendPenalty = {
  excessVnd: number;
  penaltyVnd: number;
  limitDeductionVnd: number;
  /** True for a `need` overspend in `warn_only` mode: warn, but no penalty entry. */
  warnOnly: boolean;
};

/**
 * Pure: penalty = excess x percent / 100 in integer VND, rounded half up. A `need`
 * category in `warn_only` mode gets a warning and no penalty. `excessVnd` already has the
 * exception subtracted (budget computes it). Invalid settings fall back to the defaults.
 */
export function computeOverspendPenalty(
  input: { priority: string; weeklyLimitVnd: number; spentVnd: number; excessVnd: number },
  settings: PenaltySettings,
): OverspendPenalty {
  const excessVnd = Number.isInteger(input.excessVnd) && input.excessVnd > 0 ? input.excessVnd : 0;
  const percent =
    Number.isInteger(settings.overspendPercent) &&
    settings.overspendPercent >= 0 &&
    settings.overspendPercent <= 100
      ? settings.overspendPercent
      : DEFAULT_PENALTY_SETTINGS.overspendPercent;
  const mode =
    settings.needMode === "warn_only" || settings.needMode === "penalize"
      ? settings.needMode
      : DEFAULT_PENALTY_SETTINGS.needMode;
  if (input.priority === "need" && mode === "warn_only") {
    return { excessVnd, penaltyVnd: 0, limitDeductionVnd: 0, warnOnly: excessVnd > 0 };
  }
  const penaltyVnd = Math.floor((excessVnd * percent + 50) / 100);
  return { excessVnd, penaltyVnd, limitDeductionVnd: penaltyVnd, warnOnly: false };
}

export type PenaltyLedgerEntry = {
  id: string;
  source: "overspend" | "monitoring" | "routine" | "withdrawal";
  amountVnd: number;
  status: "suspended" | "due" | "paid";
  dueDate: string;
  transferCode: string;
  /** Idempotency key of the fact that caused the penalty. */
  sourceKey: string;
  auditRefs: string[];
  issuedAt: string;
  /** Signed commitment contract in force for the cycle at issuance; null when none exists. */
  contractId: string | null;
  /** Receipt that paid the entry; set when `status` becomes `paid`. */
  paymentTransactionId?: string;
  /** First local day of the week a weekly (`monitoring`) penalty is for. */
  weekFirstDay?: string;
  /**
   * Set while the overspend behind an unpaid entry is removed: the penalty is not due, is left
   * out of every read and takes no payment sent from this instant on.
   */
  retractedAt?: string;
  /** Set on a withdrawal from penalty savings: a serious violation shown flagged. */
  flagged?: true;
  /**
   * Raises made while the entry was `due`: the amount owed before each one. A transfer sent
   * before a raise settles the amount that was asked for at that time.
   */
  raises?: readonly { at: string; fromVnd: number }[];
};

export type PenaltyAuditRecord = {
  id: string;
  penaltyId: string;
  action:
    | "penalty.created"
    | "penalty.due"
    | "penalty.paid"
    | "penalty.raised"
    | "penalty.lowered"
    | "penalty.raise_skipped"
    | "penalty.retracted"
    | "penalty.retract_skipped"
    | "penalty.reinstated"
    | "penalty.settlement_skipped"
    | "penalty.payment_after_retraction";
  at: string;
  detail: Record<string, unknown>;
};

type Stored = {
  entry: PenaltyLedgerEntry;
  eventPublishedAt: string | null;
  eventClaimed: boolean;
  paidEventPublishedAt: string | null;
  paidEventClaimed: boolean;
};

export type PenaltyPayment = {
  /** Bank reference of the receipt; one reference pays one entry only. */
  bankTransactionRef: string;
  /** Id carried by `penalty.paid` as `transactionId` (the receipt id). */
  transactionId: string;
  /** Amount the transfer settles when it was sent before a raise; the entry keeps this. */
  amountVnd?: number;
};

/** A removed overspend that had no entry, kept so an older delivery cannot create one. */
export type OverspendRemoval = {
  sourceKey: string;
  sourceEventId: string;
  sourceOccurredAt: string;
  at: string;
};

export interface PenaltyStore {
  /** Keeps the removal of the source with the latest `sourceOccurredAt`. */
  noteRemoval(userId: string, removal: OverspendRemoval): Awaitable<void>;
  findRemoval(userId: string, sourceKey: string): Awaitable<OverspendRemoval | undefined>;
  /** Atomically inserts the entry with its audit record unless (user, sourceKey) exists. */
  insertOnce(
    userId: string,
    entry: PenaltyLedgerEntry,
    audit: PenaltyAuditRecord,
  ): Awaitable<boolean>;
  findBySource(userId: string, sourceKey: string): Awaitable<PenaltyLedgerEntry | undefined>;
  claimOwedEvent(userId: string, sourceKey: string): Awaitable<PenaltyLedgerEntry | undefined>;
  releaseEventClaim(userId: string, penaltyId: string): Awaitable<void>;
  markEventPublished(userId: string, penaltyId: string, at: string): Awaitable<void>;
  /**
   * Atomically moves a `due` entry to `paid` with its audit record, unless the entry is not
   * `due` or the bank reference was already used by the user. Returns the paid entry.
   */
  markPaid(
    userId: string,
    penaltyId: string,
    payment: PenaltyPayment,
    audit: PenaltyAuditRecord,
  ): Awaitable<PenaltyLedgerEntry | undefined>;
  /**
   * Atomically moves a `suspended` entry to `due` with its audit record and re-arms its owed
   * event, so `penalty.issued` follows. Returns undefined when the entry is not `suspended`.
   */
  markDue(
    userId: string,
    penaltyId: string,
    dueDate: string,
    audit: PenaltyAuditRecord,
  ): Awaitable<PenaltyLedgerEntry | undefined>;
  /**
   * Atomically raises the amount of an unpaid entry with its audit record. Returns undefined
   * when the entry is `paid` or the amount is not larger: an amount is never lowered here.
   */
  raiseAmount(
    userId: string,
    penaltyId: string,
    raise: { amountVnd: number; dueDate: string },
    audit: PenaltyAuditRecord,
  ): Awaitable<PenaltyLedgerEntry | undefined>;
  /**
   * Atomically lowers the amount of an unpaid entry with its audit record. Returns undefined
   * when the entry is `paid` or the amount is not smaller: it is never raised here.
   */
  lowerAmount(
    userId: string,
    penaltyId: string,
    amountVnd: number,
    audit: PenaltyAuditRecord,
  ): Awaitable<PenaltyLedgerEntry | undefined>;
  /**
   * Atomically retracts an unpaid entry with its audit record. Returns undefined when the entry
   * is `paid` or already retracted. Amount and status stay as they are.
   */
  retract(
    userId: string,
    penaltyId: string,
    audit: PenaltyAuditRecord,
  ): Awaitable<PenaltyLedgerEntry | undefined>;
  /**
   * Atomically makes a retracted entry owed again, with its amount, due date and audit record.
   * Returns undefined when the entry is not retracted.
   */
  reinstate(
    userId: string,
    penaltyId: string,
    owed: { amountVnd: number; dueDate: string },
    audit: PenaltyAuditRecord,
  ): Awaitable<PenaltyLedgerEntry | undefined>;
  /** Adds an audit record to an entry without changing its money or status. */
  addAudit(userId: string, audit: PenaltyAuditRecord): Awaitable<void>;
  claimPaidEvent(userId: string, penaltyId: string): Awaitable<PenaltyLedgerEntry | undefined>;
  releasePaidEventClaim(userId: string, penaltyId: string): Awaitable<void>;
  markPaidEventPublished(userId: string, penaltyId: string, at: string): Awaitable<void>;
  list(userId: string): Awaitable<readonly PenaltyLedgerEntry[]>;
  audit(userId: string): Awaitable<readonly PenaltyAuditRecord[]>;
}

export function withoutRetraction(entry: PenaltyLedgerEntry): PenaltyLedgerEntry {
  const { retractedAt: _retractedAt, ...rest } = entry;
  return rest;
}

/**
 * Pure: a retracted entry owed again. A larger amount on a `due` entry is recorded as a raise, so
 * a transfer sent for the earlier amount still settles it.
 */
export function reinstated(
  entry: PenaltyLedgerEntry,
  owed: { amountVnd: number; dueDate: string },
  audit: PenaltyAuditRecord,
): PenaltyLedgerEntry {
  const raised = entry.status === "due" && owed.amountVnd > entry.amountVnd;
  return {
    ...withoutRetraction(entry),
    ...owed,
    ...(raised
      ? { raises: [...(entry.raises ?? []), { at: audit.at, fromVnd: entry.amountVnd }] }
      : {}),
    auditRefs: [...entry.auditRefs, audit.id],
  };
}

/** Entries are frozen; a status change replaces the entry and adds an audit record. */
export class InMemoryPenaltyStore implements PenaltyStore {
  private readonly rows = new Map<string, Stored[]>();
  private readonly audits = new Map<string, PenaltyAuditRecord[]>();
  private readonly paidRefs = new Map<string, Set<string>>();
  private readonly removals = new Map<string, OverspendRemoval>();

  noteRemoval(userId: string, removal: OverspendRemoval) {
    const key = JSON.stringify([userId, removal.sourceKey]);
    const known = this.removals.get(key);
    if (known && Date.parse(known.sourceOccurredAt) >= Date.parse(removal.sourceOccurredAt)) return;
    this.removals.set(key, Object.freeze({ ...removal }));
  }
  findRemoval(userId: string, sourceKey: string) {
    return this.removals.get(JSON.stringify([userId, sourceKey]));
  }

  insertOnce(userId: string, entry: PenaltyLedgerEntry, audit: PenaltyAuditRecord) {
    const list = this.rows.get(userId) ?? [];
    if (list.some((r) => r.entry.sourceKey === entry.sourceKey)) return false;
    list.push({
      entry: Object.freeze(entry),
      eventPublishedAt: null,
      eventClaimed: false,
      paidEventPublishedAt: null,
      paidEventClaimed: false,
    });
    this.rows.set(userId, list);
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return true;
  }
  findBySource(userId: string, sourceKey: string) {
    return this.rows.get(userId)?.find((r) => r.entry.sourceKey === sourceKey)?.entry;
  }
  claimOwedEvent(userId: string, sourceKey: string) {
    const row = this.rows.get(userId)?.find((r) => r.entry.sourceKey === sourceKey);
    if (!row || row.eventPublishedAt !== null || row.eventClaimed) return undefined;
    row.eventClaimed = true;
    return row.entry;
  }
  releaseEventClaim(_userId: string, penaltyId: string) {
    for (const list of this.rows.values())
      for (const r of list) if (r.entry.id === penaltyId) r.eventClaimed = false;
  }
  markEventPublished(_userId: string, penaltyId: string, at: string) {
    for (const list of this.rows.values())
      for (const r of list) if (r.entry.id === penaltyId) r.eventPublishedAt = at;
  }
  markPaid(userId: string, penaltyId: string, payment: PenaltyPayment, audit: PenaltyAuditRecord) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    const refs = this.paidRefs.get(userId) ?? new Set<string>();
    if (!row || row.entry.status !== "due" || refs.has(payment.bankTransactionRef))
      return undefined;
    refs.add(payment.bankTransactionRef);
    this.paidRefs.set(userId, refs);
    row.entry = Object.freeze({
      ...withoutRetraction(row.entry),
      amountVnd: payment.amountVnd ?? row.entry.amountVnd,
      status: "paid" as const,
      paymentTransactionId: payment.transactionId,
      auditRefs: [...row.entry.auditRefs, audit.id],
    });
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  markDue(userId: string, penaltyId: string, dueDate: string, audit: PenaltyAuditRecord) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    if (!row || row.entry.status !== "suspended") return undefined;
    row.entry = Object.freeze({
      ...row.entry,
      status: "due" as const,
      dueDate,
      auditRefs: [...row.entry.auditRefs, audit.id],
    });
    // The suspended notice was published; the payment request is a new owed event.
    row.eventPublishedAt = null;
    row.eventClaimed = false;
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  raiseAmount(
    userId: string,
    penaltyId: string,
    raise: { amountVnd: number; dueDate: string },
    audit: PenaltyAuditRecord,
  ) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    if (!row || row.entry.status === "paid" || raise.amountVnd <= row.entry.amountVnd)
      return undefined;
    const raises =
      row.entry.status === "due"
        ? [...(row.entry.raises ?? []), { at: audit.at, fromVnd: row.entry.amountVnd }]
        : row.entry.raises;
    row.entry = Object.freeze({
      ...row.entry,
      amountVnd: raise.amountVnd,
      dueDate: raise.dueDate,
      ...(raises ? { raises } : {}),
      auditRefs: [...row.entry.auditRefs, audit.id],
    });
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  lowerAmount(userId: string, penaltyId: string, amountVnd: number, audit: PenaltyAuditRecord) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    if (!row || row.entry.status === "paid" || amountVnd >= row.entry.amountVnd) return undefined;
    row.entry = Object.freeze({
      ...row.entry,
      amountVnd,
      auditRefs: [...row.entry.auditRefs, audit.id],
    });
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  retract(userId: string, penaltyId: string, audit: PenaltyAuditRecord) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    if (!row || row.entry.status === "paid" || row.entry.retractedAt) return undefined;
    row.entry = Object.freeze({
      ...row.entry,
      retractedAt: audit.at,
      auditRefs: [...row.entry.auditRefs, audit.id],
    });
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  reinstate(
    userId: string,
    penaltyId: string,
    owed: { amountVnd: number; dueDate: string },
    audit: PenaltyAuditRecord,
  ) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    if (!row?.entry.retractedAt) return undefined;
    row.entry = Object.freeze(reinstated(row.entry, owed, audit));
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  addAudit(userId: string, audit: PenaltyAuditRecord) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === audit.penaltyId);
    if (!row) return;
    row.entry = Object.freeze({ ...row.entry, auditRefs: [...row.entry.auditRefs, audit.id] });
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
  }
  claimPaidEvent(userId: string, penaltyId: string) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === penaltyId);
    if (!row || row.entry.status !== "paid" || row.paidEventPublishedAt !== null) return undefined;
    if (row.paidEventClaimed) return undefined;
    row.paidEventClaimed = true;
    return row.entry;
  }
  releasePaidEventClaim(_userId: string, penaltyId: string) {
    for (const list of this.rows.values())
      for (const r of list) if (r.entry.id === penaltyId) r.paidEventClaimed = false;
  }
  markPaidEventPublished(_userId: string, penaltyId: string, at: string) {
    for (const list of this.rows.values())
      for (const r of list) if (r.entry.id === penaltyId) r.paidEventPublishedAt = at;
  }
  list(userId: string) {
    return (this.rows.get(userId) ?? []).map((r) => r.entry);
  }
  audit(userId: string) {
    return this.audits.get(userId) ?? [];
  }
}

export type PenaltyServiceDeps = {
  store: PenaltyStore;
  trialStore: Pick<TrialStore, "find" | "addSuspended" | "setSuspendedAmount" | "suspended">;
  /** Source of the signed contract carried by new entries; entries get null when absent. */
  contractStore?: Pick<ContractStore, "findSigned">;
  /** Contract id of the user's open cycle; used by entries that carry no cycle id. */
  currentContractId?: (userId: string, now: Date) => Awaitable<string | null>;
  /** Contract id in force at a past instant; used to date withdrawal entries. */
  contractIdAt?: (userId: string, at: Date) => Awaitable<string | null>;
  /**
   * Instant of the user's first signed contract, undefined while none is signed. When given, a
   * withdrawal from before it is recorded but not penalised; when absent, none is waived.
   */
  firstSignedAt?: (userId: string) => Awaitable<Date | undefined>;
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** Penalty settings in force for the user; registry defaults when absent. */
  readSettings?: (userId: string) => Promise<PenaltySettings>;
  /** Terms signed for a cycle, or in force at an instant; they win over the current settings. */
  signedTermsOfCycle?: (userId: string, cycleId: string) => Promise<SignedTerms | undefined>;
  signedTermsAt?: (userId: string, at: Date) => Promise<SignedTerms | undefined>;
  /**
   * The signed contract in force at an instant no opened cycle covers; when it answers, its id
   * and terms date a withdrawal entry instead of `contractIdAt` and `signedTermsAt`.
   */
  signedOutsideCyclesAt?: (
    userId: string,
    at: Date,
  ) => Promise<{ contractId: string; terms: SignedTerms | undefined } | undefined>;
  /**
   * Resolves the `MW-PH-C<seq>W<week>-<category>` payment code. The cycle sequence and the
   * category short code live in `budget`; without a resolver a deterministic code is built
   * from the ids.
   */
  resolveTransferCode?: (
    userId: string,
    ref: { cycleId: string; weekIndex: number; categoryId: string },
  ) => Promise<string>;
  /**
   * Tells whether a receipt account hint is the user's penalty savings account. The account
   * codes live in `budget`; without a resolver the seeded code `PEN` (any case) is accepted.
   */
  isPenaltySavingsAccount?: (userId: string, bankAccountHint: string) => Promise<boolean>;
  /** Penalty debt carried over; without it no debt is tracked. */
  debtStore?: PenaltyDebtStore;
  /**
   * The user's `want` categories with the unspent part of the limit, in the user's order.
   * Lives in `budget`; without a reader no source allocation or debt is recorded.
   */
  readWantList?: (
    userId: string,
    ref: { cycleId: string; weekIndex: number },
  ) => Promise<readonly WantLimit[]>;
  dueDays?: number;
  newId?: () => string;
  onPublishError?: (err: unknown) => void;
};

export const DEFAULT_PENALTY_SAVINGS_CODE = "PEN";

/** Audit actions that decide what an entry asks for; an older report cannot undo them. */
const AMOUNT_ACTIONS: readonly PenaltyAuditRecord["action"][] = [
  "penalty.created",
  "penalty.raised",
  "penalty.lowered",
  "penalty.retracted",
  "penalty.reinstated",
];

/** Uppercase, strip diacritics (including d-stroke) and every non-alphanumeric. Same as budget. */
export function normalizeMemo(memo: string): string {
  return memo
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[đĐ]/g, "D")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * Pure: the amount a transfer of `paidVnd` sent at `sentAt` settles, or undefined when it does
 * not cover the entry. A transfer sent before a raise, or within `graceMs` after it (the user
 * may have read the old amount), only had to cover the amount owed before that raise.
 */
export function settledAmountVnd(
  entry: Pick<PenaltyLedgerEntry, "amountVnd" | "raises">,
  paidVnd: number,
  sentAt: string,
  graceMs = 0,
): number | undefined {
  if (paidVnd >= entry.amountVnd) return entry.amountVnd;
  const next = entry.raises?.find((r) => Date.parse(sentAt) < Date.parse(r.at) + graceMs);
  return next && paidVnd >= next.fromVnd ? next.fromVnd : undefined;
}

export type MonitoringInput = {
  sourceKey: string;
  amountVnd: number;
  transferCode: string;
  detail: Record<string, unknown>;
  /** When the fact behind the penalty happened (ISO); trial status and contract follow it. */
  factAt?: string;
  /** Signed contract that priced the penalty; the one in force at `factAt` when absent. */
  contractId?: string;
};

export type PaymentResult =
  | { status: "paid"; duplicate: false }
  /** A transfer named an unpaid entry but did not cover it; the user was told the amount owed. */
  | { status: "underpaid"; owedVnd: number }
  | { status: "ignored" };

export type OverspendResult =
  | { status: "none"; warnOnly: boolean; amountVnd: 0; duplicate: false }
  | { status: "suspended" | "due"; warnOnly: false; amountVnd: number; duplicate: boolean };

/** Every method takes `now`; nothing here reads the system clock. */
export function createPenaltyService(deps: PenaltyServiceDeps) {
  const newId = deps.newId ?? randomUUID;
  const readSettings = deps.readSettings ?? (async () => DEFAULT_PENALTY_SETTINGS);
  const dueDays = deps.dueDays ?? DEFAULT_PENALTY_DUE_DAYS;

  /** The user's settings, with the values signed for the overspend's cycle when there are any. */
  async function overspendSettings(userId: string, event: EventEnvelope) {
    const current = await readSettings(userId);
    const { cycleId } = event.payload as EventPayload<"overspend.detected">;
    const signed = await deps.signedTermsOfCycle?.(userId, cycleId);
    if (!signed) return current;
    const { needMode, overspendPercent, wantDeductionOrder } = signed;
    return { ...current, needMode, overspendPercent, wantDeductionOrder };
  }
  const resolveCode =
    deps.resolveTransferCode ??
    (async (_u, r) => `MW-PH-C${r.cycleId.slice(0, 8)}W${r.weekIndex}-${r.categoryId.slice(0, 8)}`);

  async function emitOwed(userId: string, sourceKey: string, now: Date): Promise<void> {
    const e = await deps.store.claimOwedEvent(userId, sourceKey);
    if (!e) return;
    // Nothing is asked for a retracted entry; the request stays owed in case it is reinstated.
    if (e.retractedAt) {
      await deps.store.releaseEventClaim(userId, e.id);
      return;
    }
    const base = { userId, schemaVersion: EVENT_SCHEMA_VERSION, occurredAt: now.toISOString() };
    const ref = { penaltyId: e.id, source: e.source, amountVnd: e.amountVnd };
    // Suspended penalties never send a payment request: only `penalty.suspended` goes out.
    const event =
      e.status === "suspended"
        ? {
            ...base,
            id: `penalty-suspended-${e.id}`,
            type: "penalty.suspended",
            payload: ref satisfies EventPayload<"penalty.suspended">,
          }
        : {
            ...base,
            id: `penalty-issued-${e.id}`,
            type: "penalty.issued",
            payload: {
              ...ref,
              transferCode: e.transferCode,
              dueDate: e.dueDate,
            } satisfies EventPayload<"penalty.issued">,
          };
    try {
      await deps.publish?.(event as EventEnvelope);
      await deps.store.markEventPublished(userId, e.id, now.toISOString());
    } catch (err) {
      await deps.store.releaseEventClaim(userId, e.id);
      deps.onPublishError?.(err);
    }
  }

  const isPenaltySavings =
    deps.isPenaltySavingsAccount ??
    (async (_u: string, hint: string) =>
      normalizeMemo(hint) === normalizeMemo(DEFAULT_PENALTY_SAVINGS_CODE));

  /**
   * Allocates the part of the penalty not yet allocated (all of it at issuance, the increase
   * after a raise) plus the debt carried so far over the want list; the shortfall is the new
   * debt. A redelivery does not change the balance.
   */
  async function recordSources(
    userId: string,
    entry: PenaltyLedgerEntry,
    ref: { cycleId: string; weekIndex: number },
    order: readonly string[],
    now: Date,
  ): Promise<void> {
    if (!deps.debtStore || !deps.readWantList) return;
    // The caller holds the user's queue, so no other allocation runs in between.
    const earlier = (await deps.debtStore.list(userId)).filter((r) => r.penaltyId === entry.id);
    const isRaise = earlier.length > 0;
    const newVnd = entry.amountVnd - earlier.reduce((sum, r) => sum + r.penaltyVnd, 0);
    if (isRaise && newVnd <= 0) return;
    const wants = await deps.readWantList(userId, ref);
    const carriedInVnd = await deps.debtStore.balance(userId);
    const result = allocatePenaltySource({
      penaltyVnd: newVnd + carriedInVnd,
      wants,
      order,
    });
    await deps.debtStore.insertOnce(userId, {
      id: newId(),
      penaltyId: entry.id,
      at: now.toISOString(),
      carriedInVnd,
      penaltyVnd: newVnd,
      ...(isRaise ? { raisedToVnd: entry.amountVnd } : {}),
      deductions: result.deductions,
      shortfallVnd: result.shortfallVnd,
    });
  }

  async function emitPaid(userId: string, penaltyId: string, now: Date): Promise<void> {
    const e = await deps.store.claimPaidEvent(userId, penaltyId);
    if (!e) return;
    try {
      await deps.publish?.({
        id: `penalty-paid-${e.id}`,
        type: "penalty.paid",
        userId,
        schemaVersion: EVENT_SCHEMA_VERSION,
        occurredAt: now.toISOString(),
        payload: {
          penaltyId: e.id,
          source: e.source,
          amountVnd: e.amountVnd,
          transactionId: e.paymentTransactionId!,
        } satisfies EventPayload<"penalty.paid">,
      } as EventEnvelope);
      await deps.store.markPaidEventPublished(userId, e.id, now.toISOString());
    } catch (err) {
      await deps.store.releasePaidEventClaim(userId, e.id);
      deps.onPublishError?.(err);
    }
  }

  /**
   * True when the event is older than the report that set the current amount: the time of the
   * latest created, raised, lowered, retracted or reinstated record (its source event time, else
   * its processing time).
   */
  async function isStale(
    userId: string,
    entry: PenaltyLedgerEntry,
    event: EventEnvelope,
  ): Promise<boolean> {
    const eventAt = Date.parse(event.occurredAt);
    if (Number.isNaN(eventAt)) return false;
    let last = -Infinity;
    for (const a of await deps.store.audit(userId)) {
      if (a.penaltyId !== entry.id || !AMOUNT_ACTIONS.includes(a.action)) {
        continue;
      }
      const source = Date.parse(String(a.detail.sourceOccurredAt ?? ""));
      last = Math.max(last, Number.isNaN(source) ? Date.parse(a.at) : source);
    }
    return eventAt < last;
  }

  /**
   * Budget reported the week of an existing overspend penalty again. A larger excess raises the
   * same entry, with the percent and need mode in force when it was created. A smaller excess
   * (a category correction) lowers an unpaid entry, audited. A zero excess retracts an unpaid
   * entry, and a later excess reinstates it. A report older than the last applied one changes
   * nothing. A paid entry is closed: a larger or removed excess is only audited, once, and no
   * money is asked for or given back.
   */
  async function raiseOverspend(
    userId: string,
    entry: PenaltyLedgerEntry,
    event: EventEnvelope,
    current: PenaltySettings,
    now: Date,
  ): Promise<PenaltyLedgerEntry> {
    const p = event.payload as EventPayload<"overspend.detected">;
    const created = (await deps.store.audit(userId)).find(
      (a) => a.penaltyId === entry.id && a.action === "penalty.created",
    )?.detail;
    const result = computeOverspendPenalty(p, {
      ...current,
      overspendPercent: (created?.percent as number | undefined) ?? current.overspendPercent,
      needMode: (created?.needMode as NeedOverspendMode | undefined) ?? current.needMode,
    });
    // A report older than the one last applied is a late redelivery: it changes nothing.
    if (await isStale(userId, entry, event)) return entry;
    const cause = {
      sourceEventId: event.id,
      sourceOccurredAt: event.occurredAt,
      fromVnd: entry.amountVnd,
      excessVnd: result.excessVnd,
      status: entry.status,
    };
    const record = (
      action: PenaltyAuditRecord["action"],
      detail: Record<string, unknown>,
    ): PenaltyAuditRecord => ({
      id: newId(),
      penaltyId: entry.id,
      action,
      at: now.toISOString(),
      detail: { ...cause, ...detail },
    });
    // The user gets the full payment window again for a larger or reinstated amount.
    const freshDueDate = () =>
      new Date(Math.max(Date.parse(entry.dueDate), now.getTime() + dueDays * DAY_MS)).toISOString();

    if (result.excessVnd === 0) {
      if (entry.status === "paid") {
        const noted = (await deps.store.audit(userId)).some(
          (a) => a.penaltyId === entry.id && a.action === "penalty.retract_skipped",
        );
        if (noted) return entry;
        await deps.store.addAudit(
          userId,
          record("penalty.retract_skipped", { reason: "already_paid" }),
        );
        return (await deps.store.findBySource(userId, entry.sourceKey))!;
      }
      const audit = record("penalty.retracted", { reason: "overspend_removed" });
      return (await deps.store.retract(userId, entry.id, audit)) ?? entry;
    }
    if (entry.retractedAt) {
      // An excess whose penalty rounds to nothing, or only warns, owes nothing still.
      if (result.penaltyVnd <= 0) return entry;
      const audit = record("penalty.reinstated", { toVnd: result.penaltyVnd });
      const owed = { amountVnd: result.penaltyVnd, dueDate: freshDueDate() };
      return (await deps.store.reinstate(userId, entry.id, owed, audit)) ?? entry;
    }
    if (entry.status !== "paid" && result.penaltyVnd > 0 && result.penaltyVnd < entry.amountVnd) {
      const lowered: PenaltyAuditRecord = {
        id: newId(),
        penaltyId: entry.id,
        action: "penalty.lowered",
        at: now.toISOString(),
        detail: {
          sourceEventId: event.id,
          sourceOccurredAt: event.occurredAt,
          fromVnd: entry.amountVnd,
          toVnd: result.penaltyVnd,
          excessVnd: result.excessVnd,
          status: entry.status,
        },
      };
      return (await deps.store.lowerAmount(userId, entry.id, result.penaltyVnd, lowered)) ?? entry;
    }
    if (result.penaltyVnd <= entry.amountVnd) return entry;
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: entry.id,
      action: entry.status === "paid" ? "penalty.raise_skipped" : "penalty.raised",
      at: now.toISOString(),
      detail: {
        sourceEventId: event.id,
        sourceOccurredAt: event.occurredAt,
        fromVnd: entry.amountVnd,
        toVnd: result.penaltyVnd,
        excessVnd: result.excessVnd,
        status: entry.status,
        ...(entry.status === "paid" ? { reason: "already_paid" } : {}),
      },
    };
    if (entry.status === "paid") {
      const noted = (await deps.store.audit(userId)).some(
        (a) =>
          a.penaltyId === entry.id &&
          a.action === "penalty.raise_skipped" &&
          a.detail.toVnd === result.penaltyVnd,
      );
      if (!noted) await deps.store.addAudit(userId, audit);
      return (await deps.store.findBySource(userId, entry.sourceKey))!;
    }
    const dueDate = freshDueDate();
    const raised = await deps.store.raiseAmount(
      userId,
      entry.id,
      { amountVnd: result.penaltyVnd, dueDate },
      audit,
    );
    return raised ?? entry;
  }

  const oneAtATime = createKeyedQueue();

  async function addToTrial(userId: string, e: PenaltyLedgerEntry): Promise<void> {
    if (e.status !== "suspended") return;
    await deps.trialStore.addSuspended(userId, [
      { id: e.id, source: e.source, amountVnd: e.amountVnd },
    ]);
  }

  /**
   * Brings the trial ledger in step with an existing entry, so a crash between the two writes
   * cannot leave a suspended penalty that the trial never settles.
   */
  async function repairTrial(userId: string, e: PenaltyLedgerEntry): Promise<void> {
    if (e.status !== "suspended") return;
    await addToTrial(userId, e);
    await deps.trialStore.setSuspendedAmount(userId, e.id, e.retractedAt ? 0 : e.amountVnd);
  }

  const repeated = (e: PenaltyLedgerEntry): OverspendResult =>
    e.retractedAt
      ? { status: "none", warnOnly: false, amountVnd: 0, duplicate: false }
      : {
          status: e.status === "suspended" ? "suspended" : "due",
          warnOnly: false,
          amountVnd: e.amountVnd,
          duplicate: true,
        };

  /** The record of a trial settlement that passed over this entry because it was retracted. */
  async function settlementSkip(
    userId: string,
    penaltyId: string,
  ): Promise<PenaltyAuditRecord | undefined> {
    return (await deps.store.audit(userId)).find(
      (a) => a.penaltyId === penaltyId && a.action === "penalty.settlement_skipped",
    );
  }

  /** When an amount settled now is payable: the usual window, or the last installment if later. */
  function settlementDueDate(installments: SettlementLine["installments"], now: Date): string {
    const last = Math.max(
      0,
      ...installments.map((i) => Date.parse(i.dueDate)).filter(Number.isFinite),
    );
    return new Date(Math.max(now.getTime() + dueDays * DAY_MS, last)).toISOString();
  }

  /**
   * The trial settles only what is owed at that moment, so a suspended entry reinstated after it
   * would stay suspended for good: it becomes due here. The settlement passed over an entry it
   * found retracted (even when the trial is not yet recorded as settled), or one the trial ledger
   * no longer holds as suspended, also when a crash interrupted an earlier try.
   */
  async function dueAfterTrial(
    userId: string,
    entry: PenaltyLedgerEntry,
    wasRetracted: boolean,
    now: Date,
  ): Promise<PenaltyLedgerEntry> {
    if (entry.status !== "suspended") return entry;
    const skip = await settlementSkip(userId, entry.id);
    if (!skip) {
      const waiting = (await deps.trialStore.suspended(userId)).some((e) => e.id === entry.id);
      const settled = (await deps.trialStore.find(userId))?.state === "settled";
      if (waiting && !(wasRetracted && settled)) return entry;
    }
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: entry.id,
      action: "penalty.due",
      at: now.toISOString(),
      detail: { reason: "reinstated_after_trial", amountVnd: entry.amountVnd },
    };
    const installments = (skip?.detail.installments ?? []) as SettlementLine["installments"];
    const dueDate = settlementDueDate(installments, now);
    return (await deps.store.markDue(userId, entry.id, dueDate, audit)) ?? entry;
  }

  /** Redelivery or a later report for a week that already has its penalty. */
  async function onExistingOverspend(
    userId: string,
    existing: PenaltyLedgerEntry,
    event: EventEnvelope,
    now: Date,
  ): Promise<OverspendResult> {
    const settings = await overspendSettings(userId, event);
    let entry = await raiseOverspend(userId, existing, event, settings, now);
    await repairTrial(userId, entry);
    if (!entry.retractedAt) {
      entry = await dueAfterTrial(userId, entry, Boolean(existing.retractedAt), now);
      await recordSources(
        userId,
        entry,
        event.payload as EventPayload<"overspend.detected">,
        settings.wantDeductionOrder ?? [],
        now,
      );
    }
    return repeated(entry);
  }

  return {
    /**
     * Consumes `receipt.parsed`: an incoming transfer into the penalty savings account whose
     * memo contains the transfer code of a `due` entry and whose amount covers it marks the
     * entry `paid` (audited, once per bank reference) and emits `penalty.paid`. Anything else
     * changes nothing. A failed publish is retried by the next delivery of the receipt.
     */
    async onReceiptParsed(event: EventEnvelope, now: Date): Promise<PaymentResult> {
      const { userId } = event;
      const { result, penaltyId, underpaid } = await oneAtATime(userId, () => pay(event, now));
      if (penaltyId) await emitPaid(userId, penaltyId, now);
      if (underpaid) await emitStillOwed(userId, underpaid.entry, underpaid.receiptId, now);
      return result;
    },

    /**
     * Trial settlement: each settled suspended entry becomes `due` (audited) and `penalty.issued`
     * goes out. The due date is the later of the usual due window and the last installment, so
     * the whole amount stays payable. Idempotent: entries that are not suspended are skipped.
     */
    async onTrialSettled(userId: string, lines: SettlementLine[], now: Date): Promise<void> {
      for (const line of lines) {
        const sourceKey = await oneAtATime(userId, () => makeDue(userId, line, now));
        // Also covers an owed event that failed to publish on an earlier run.
        if (sourceKey) await emitOwed(userId, sourceKey, now);
      }
    },

    /**
     * Consumes `overspend.detected`: computes the penalty from the user's settings, writes
     * one ledger entry with its audit record, then emits `penalty.suspended` while the
     * trial runs and `penalty.issued` (status `due`) after it.
     */
    async onOverspendDetected(event: EventEnvelope, now: Date): Promise<OverspendResult> {
      const { userId } = event;
      const p = event.payload as EventPayload<"overspend.detected">;
      const sourceKey = `overspend:${p.cycleId}:${p.weekIndex}:${p.categoryId}`;
      const result = await oneAtATime(userId, () => bookOverspend(sourceKey, event, now));
      if (result.status !== "none") await emitOwed(userId, sourceKey, now);
      return result;
    },

    /**
     * Issues one monitoring penalty computed by the weekly job (the amount is already decided
     * by code from recorded fault points). One ledger entry with its audit record per
     * `sourceKey`; suspended during the trial, otherwise `due`. A repeat call adds no entry and
     * only re-sends an event that is still owed. Money is not allocated from the want list here.
     */
    async issueMonitoring(
      userId: string,
      input: MonitoringInput,
      now: Date,
    ): Promise<{ penaltyId: string; status: "suspended" | "due"; duplicate: boolean }> {
      const result = await oneAtATime(userId, () => bookMonitoring(userId, input, now));
      await emitOwed(userId, input.sourceKey, now);
      return result;
    },

    /**
     * Consumes `penalty_savings.withdrawal_detected`: money left the penalty savings account.
     * The user repays it and pays `penalty.withdrawal_extra_percent` extra, so one flagged
     * `withdrawal` entry of repayment plus extra is issued. Contract and trial status follow the
     * time of the withdrawal (`occurredAt`), however late it arrives: one made before the trial
     * ended is suspended. The due date counts from processing (`now`), so the user always has the
     * full window to pay. One made before the first signed contract is not penalised. Once per bank transaction, or per event when a balance reconciliation
     * found it without one. It is not taken from the want list and creates no debt.
     */
    async onWithdrawalDetected(event: EventEnvelope, now: Date): Promise<OverspendResult> {
      const { userId } = event;
      const p = event.payload as EventPayload<"penalty_savings.withdrawal_detected">;
      const sourceKey = `withdrawal:${p.bankAccountId}:${p.transactionId ?? `event:${event.id}`}`;
      const result = await oneAtATime(userId, () => bookWithdrawal(sourceKey, event, now));
      if (result.status !== "none") await emitOwed(userId, sourceKey, now);
      return result;
    },
  };

  /**
   * Tells the user the amount still owed on a raised entry a transfer did not cover: the payment
   * request again with the current amount. One event per receipt; a failed publish is retried
   * by the next delivery of the receipt.
   */
  async function emitStillOwed(
    userId: string,
    e: PenaltyLedgerEntry,
    receiptId: string,
    now: Date,
  ): Promise<void> {
    try {
      await deps.publish?.({
        id: `penalty-owed-${e.id}-${receiptId}`,
        type: "penalty.issued",
        userId,
        schemaVersion: EVENT_SCHEMA_VERSION,
        occurredAt: now.toISOString(),
        payload: {
          penaltyId: e.id,
          source: e.source,
          amountVnd: e.amountVnd,
          transferCode: e.transferCode,
          dueDate: e.dueDate,
        } satisfies EventPayload<"penalty.issued">,
      } as EventEnvelope);
    } catch (err) {
      deps.onPublishError?.(err);
    }
  }

  /**
   * Keeps a trace of money sent for a retracted penalty, once per bank reference. No rule says
   * what happens to it, so nothing else changes.
   */
  async function noteLatePayment(
    userId: string,
    e: PenaltyLedgerEntry,
    event: EventEnvelope,
    now: Date,
  ): Promise<void> {
    const p = event.payload as EventPayload<"receipt.parsed">;
    const noted = (await deps.store.audit(userId)).some(
      (a) =>
        a.action === "penalty.payment_after_retraction" &&
        a.detail.bankTransactionRef === p.bankTransactionRef,
    );
    if (noted) return;
    await deps.store.addAudit(userId, {
      id: newId(),
      penaltyId: e.id,
      action: "penalty.payment_after_retraction",
      at: now.toISOString(),
      detail: {
        sourceEventId: event.id,
        receiptId: p.receiptId,
        bankTransactionRef: p.bankTransactionRef,
        paidVnd: p.amountVnd,
      },
    });
  }

  async function pay(
    event: EventEnvelope,
    now: Date,
  ): Promise<{
    result: PaymentResult;
    penaltyId?: string;
    underpaid?: { entry: PenaltyLedgerEntry; receiptId: string };
  }> {
    const { userId } = event;
    const settings = await readSettings(userId);
    const graceMs =
      (settings.paymentGraceDays ?? DEFAULT_PENALTY_SETTINGS.paymentGraceDays ?? 0) * DAY_MS;
    const p = event.payload as EventPayload<"receipt.parsed">;
    const memo = normalizeMemo(p.memo);
    let match: PenaltyLedgerEntry | undefined;
    let owedVnd = 0;
    let short: PenaltyLedgerEntry | undefined;
    if (
      p.direction === "in" &&
      memo !== "" &&
      (await isPenaltySavings(userId, p.bankAccountHint))
    ) {
      let best = 0;
      for (const e of await deps.store.list(userId)) {
        const code = normalizeMemo(e.transferCode);
        const settles = settledAmountVnd(e, p.amountVnd, p.occurredAt, graceMs);
        if (e.status !== "due" || code === "" || !memo.includes(code) || code.length <= best)
          continue;
        // Sent once the penalty was no longer due: nothing to settle.
        if (e.retractedAt && Date.parse(p.occurredAt) >= Date.parse(e.retractedAt)) {
          await noteLatePayment(userId, e, event, now);
          continue;
        }
        best = code.length;
        if (settles !== undefined) {
          match = e;
          owedVnd = settles;
          short = undefined;
        } else {
          match = undefined;
          // Nothing is asked for a retracted entry, so too little for it is not chased.
          short = e.retractedAt ? undefined : e;
        }
      }
    }
    if (!match) {
      // A receipt already booked may still owe its event after a failed publish.
      const paid = (await deps.store.list(userId)).find(
        (e) => e.paymentTransactionId === p.receiptId && e.status === "paid",
      );
      if (!paid && short?.raises?.length)
        return {
          result: { status: "underpaid", owedVnd: short.amountVnd },
          underpaid: { entry: short, receiptId: p.receiptId },
        };
      return { result: { status: "ignored" }, penaltyId: paid?.id };
    }
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: match.id,
      action: "penalty.paid",
      at: now.toISOString(),
      detail: {
        sourceEventId: event.id,
        receiptId: p.receiptId,
        bankTransactionRef: p.bankTransactionRef,
        paidVnd: p.amountVnd,
        penaltyVnd: owedVnd,
        ...(owedVnd < match.amountVnd ? { raisedToVnd: match.amountVnd } : {}),
        transferCode: match.transferCode,
      },
    };
    const paid = await deps.store.markPaid(
      userId,
      match.id,
      {
        bankTransactionRef: p.bankTransactionRef,
        transactionId: p.receiptId,
        amountVnd: owedVnd,
      },
      audit,
    );
    if (!paid) return { result: { status: "ignored" } };
    return { result: { status: "paid", duplicate: false }, penaltyId: paid.id };
  }

  async function makeDue(
    userId: string,
    line: SettlementLine,
    now: Date,
  ): Promise<string | undefined> {
    const entry = (await deps.store.list(userId)).find((e) => e.id === line.entryId);
    if (!entry) return undefined;
    // A retracted entry owes nothing when the trial settles; the record makes it due if it is
    // reinstated, also before the trial is recorded as settled.
    if (entry.retractedAt) {
      if (entry.status === "suspended" && !(await settlementSkip(userId, entry.id))) {
        await deps.store.addAudit(userId, {
          id: newId(),
          penaltyId: entry.id,
          action: "penalty.settlement_skipped",
          at: now.toISOString(),
          detail: { reason: "retracted", installments: line.installments },
        });
      }
      return undefined;
    }
    const dueDate = settlementDueDate(line.installments, now);
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: entry.id,
      action: "penalty.due",
      at: now.toISOString(),
      detail: {
        reason: "trial_settled",
        installments: line.installments,
        amountVnd: entry.amountVnd,
      },
    };
    await deps.store.markDue(userId, entry.id, dueDate, audit);
    return entry.sourceKey;
  }

  /** Time of the fact, never later than processing: a clock that is ahead must not win. */
  function factTime(occurredAt: string | undefined, now: Date): Date {
    const t = occurredAt === undefined ? NaN : Date.parse(occurredAt);
    return Number.isNaN(t) || t > now.getTime() ? now : new Date(t);
  }

  async function bookOverspend(
    sourceKey: string,
    event: EventEnvelope,
    now: Date,
  ): Promise<OverspendResult> {
    const { userId } = event;
    const p = event.payload as EventPayload<"overspend.detected">;
    const existing = await deps.store.findBySource(userId, sourceKey);
    if (existing) return onExistingOverspend(userId, existing, event, now);

    const settings = await overspendSettings(userId, event);
    const result = computeOverspendPenalty(
      {
        priority: p.priority,
        weeklyLimitVnd: p.weeklyLimitVnd,
        spentVnd: p.spentVnd,
        excessVnd: p.excessVnd,
      },
      settings,
    );
    const none: OverspendResult = {
      status: "none",
      warnOnly: result.warnOnly,
      amountVnd: 0,
      duplicate: false,
    };
    if (result.excessVnd === 0) {
      await deps.store.noteRemoval(userId, {
        sourceKey,
        sourceEventId: event.id,
        sourceOccurredAt: event.occurredAt,
        at: now.toISOString(),
      });
    }
    if (result.penaltyVnd <= 0) return none;
    // An overspend delivered again after its removal was already applied.
    const removal = await deps.store.findRemoval(userId, sourceKey);
    if (removal && Date.parse(event.occurredAt) < Date.parse(removal.sourceOccurredAt)) return none;

    const at = factTime(event.occurredAt, now);
    const trial = await deps.trialStore.find(userId);
    const inTrial = trial !== undefined && at.getTime() < Date.parse(trial.endsAt);
    const id = newId();
    const entry: PenaltyLedgerEntry = {
      id,
      source: "overspend",
      amountVnd: result.penaltyVnd,
      status: inTrial ? "suspended" : "due",
      dueDate: new Date(now.getTime() + dueDays * DAY_MS).toISOString(),
      transferCode: await resolveCode(userId, p),
      sourceKey,
      auditRefs: [],
      issuedAt: now.toISOString(),
      contractId:
        (await deps.contractStore?.findSigned(userId, p.cycleId))?.id ??
        (await deps.contractIdAt?.(userId, at)) ??
        (await deps.currentContractId?.(userId, now)) ??
        null,
    };
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: id,
      action: "penalty.created",
      at: now.toISOString(),
      detail: {
        sourceEventId: event.id,
        sourceOccurredAt: event.occurredAt,
        sourceKey,
        priority: p.priority,
        excessVnd: result.excessVnd,
        percent: settings.overspendPercent,
        needMode: settings.needMode,
        status: entry.status,
      },
    };
    entry.auditRefs.push(audit.id);
    // The entry may already exist when another instance wrote it.
    if (!(await deps.store.insertOnce(userId, entry, audit))) {
      const other = (await deps.store.findBySource(userId, sourceKey))!;
      return onExistingOverspend(userId, other, event, now);
    }
    await repairTrial(userId, entry);
    await recordSources(userId, entry, p, settings.wantDeductionOrder ?? [], now);
    return {
      status: entry.status,
      warnOnly: false,
      amountVnd: entry.amountVnd,
      duplicate: false,
    } as OverspendResult;
  }

  async function bookMonitoring(
    userId: string,
    input: MonitoringInput,
    now: Date,
  ): Promise<{ penaltyId: string; status: "suspended" | "due"; duplicate: boolean }> {
    const existing = await deps.store.findBySource(userId, input.sourceKey);
    if (existing) {
      await repairTrial(userId, existing);
      return {
        penaltyId: existing.id,
        status: existing.status === "suspended" ? "suspended" : "due",
        duplicate: true,
      };
    }
    const at = factTime(input.factAt, now);
    const trial = await deps.trialStore.find(userId);
    const inTrial = trial !== undefined && at.getTime() < Date.parse(trial.endsAt);
    const id = newId();
    const entry: PenaltyLedgerEntry = {
      id,
      source: "monitoring",
      amountVnd: input.amountVnd,
      status: inTrial ? "suspended" : "due",
      dueDate: new Date(now.getTime() + dueDays * DAY_MS).toISOString(),
      transferCode: input.transferCode,
      sourceKey: input.sourceKey,
      auditRefs: [],
      issuedAt: now.toISOString(),
      contractId:
        input.contractId ??
        (await deps.contractIdAt?.(userId, at)) ??
        (await deps.currentContractId?.(userId, now)) ??
        null,
      ...(typeof input.detail.firstDay === "string" ? { weekFirstDay: input.detail.firstDay } : {}),
    };
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: id,
      action: "penalty.created",
      at: now.toISOString(),
      detail: {
        ...input.detail,
        factAt: at.toISOString(),
        sourceKey: input.sourceKey,
        contractId: entry.contractId,
        status: entry.status,
      },
    };
    entry.auditRefs.push(audit.id);
    const inserted = await deps.store.insertOnce(userId, entry, audit);
    if (inserted) await addToTrial(userId, entry);
    return {
      penaltyId: id,
      status: entry.status === "suspended" ? "suspended" : "due",
      duplicate: !inserted,
    };
  }

  async function bookWithdrawal(
    sourceKey: string,
    event: EventEnvelope,
    now: Date,
  ): Promise<OverspendResult> {
    const { userId } = event;
    const p = event.payload as EventPayload<"penalty_savings.withdrawal_detected">;
    const existing = await deps.store.findBySource(userId, sourceKey);
    if (existing) {
      await repairTrial(userId, existing);
      return repeated(existing);
    }
    const settings = await readSettings(userId);
    const factAt = factTime(event.occurredAt, now);
    const outside = await deps.signedOutsideCyclesAt?.(userId, factAt);
    const signed = outside ? outside.terms : await deps.signedTermsAt?.(userId, factAt);
    const extraPercent =
      signed?.withdrawalExtraPercent ??
      settings.withdrawalExtraPercent ??
      DEFAULT_WITHDRAWAL_SETTINGS.extraPercent;
    const result = computeWithdrawalPenalty(p.amountVnd, { extraPercent });
    if (result.totalVnd <= 0) {
      return { status: "none", warnOnly: false, amountVnd: 0, duplicate: false };
    }
    // Never later than now: a clock that is ahead must not move the entry into the future.
    const occurred = Date.parse(event.occurredAt);
    const at = new Date(occurred < now.getTime() ? occurred : now.getTime());
    // Before the first signed contract there is no commitment to break: no penalty, however late.
    if (deps.firstSignedAt) {
      const first = await deps.firstSignedAt(userId);
      if (first === undefined || at.getTime() < first.getTime()) {
        return { status: "none", warnOnly: false, amountVnd: 0, duplicate: false };
      }
    }
    // No state check: the trial may have ended or settled by the time the report arrives;
    // the trial job settles an entry added late.
    const trial = await deps.trialStore.find(userId);
    const inTrial = trial !== undefined && at.getTime() < Date.parse(trial.endsAt);
    const id = newId();
    const entry: PenaltyLedgerEntry = {
      id,
      source: "withdrawal",
      amountVnd: result.totalVnd,
      status: inTrial ? "suspended" : "due",
      dueDate: new Date(now.getTime() + dueDays * DAY_MS).toISOString(),
      transferCode: `MW-PH-WD-${(p.transactionId ?? event.id).replace(/-/g, "").slice(0, 8)}`,
      sourceKey,
      auditRefs: [],
      issuedAt: now.toISOString(),
      contractId: outside?.contractId ?? (await deps.contractIdAt?.(userId, at)) ?? null,
      flagged: true,
    };
    const audit: PenaltyAuditRecord = {
      id: newId(),
      penaltyId: id,
      action: "penalty.created",
      at: now.toISOString(),
      detail: {
        sourceEventId: event.id,
        sourceKey,
        flagged: true,
        occurredAt: at.toISOString(),
        bankAccountId: p.bankAccountId,
        transactionId: p.transactionId,
        detectedBy: p.detectedBy,
        repaymentVnd: result.repaymentVnd,
        extraVnd: result.extraVnd,
        extraPercent,
        status: entry.status,
      },
    };
    entry.auditRefs.push(audit.id);
    const inserted = await deps.store.insertOnce(userId, entry, audit);
    if (inserted) await addToTrial(userId, entry);
    return {
      status: entry.status,
      warnOnly: false,
      amountVnd: entry.amountVnd,
      duplicate: !inserted,
    } as OverspendResult;
  }
}

export type PenaltyService = ReturnType<typeof createPenaltyService>;
