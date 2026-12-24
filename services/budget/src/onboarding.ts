import {
  SETTINGS,
  UNASSIGNED_ACCOUNT_ID,
  type BankAccount,
  type BudgetCategory,
  type BudgetCycle,
  type EventEnvelope,
  type Locale,
  type PlannedItem,
  type SettingKey,
} from "@my-wife/contracts";
import { t } from "./i18n";
import { buildWeekLimits, type CyclePlan, type WeekSplit } from "./cycle-plan";
import { RESERVED_SHORT_CODES } from "./transfer-codes";
import { openedFirstDay } from "./cycle-week";
import { defaultPenaltySavingsUnlock, type PenaltySavingsUnlock } from "./penalty-savings-unlock";
import {
  buildSampleBudget,
  firstCycleTotalVnd,
  fixedCostsNoteFrom,
  type SampleCategoryTemplate,
} from "./sample-budget";
import { sampleBankDetails } from "./bank-accounts";
import {
  addAccount,
  deleteAccount,
  placeDraftCategories,
  updateAccount,
  type AccountChangeResult,
  type AccountInput,
} from "./account-changes";
import { isGapSpend, type TransactionRecord } from "./transactions";
import { applyDeadlineAllocation, awaitsCategory, canBeAllocated } from "./deadline-allocation";
import { linkReversals, netHeldReversals, reevaluateReversals } from "./reversals";
import { acceptsSettlement, unbookableReason, type AnomalyRecord } from "./unknown-spend";
import type { DebtRecord } from "./debts";
import type {
  LimitAdjustment,
  SettleExcess,
  OverspendRecord,
  PenaltyDebt,
  DeferredWeekClose,
  WeekCloseOutcome,
} from "./overspend";
import type { WeekRecompute } from "./over-limit";
import type { ExceptionClaim } from "./exceptions";
import { sameReceipt, type HeldReceipt } from "./held-receipts";
import type { AllocateSurplus, CycleCloseRecord, OverspendTerms, SurplusShares } from "./surplus";
import {
  addSpendToRunningCycle,
  applyLateSpend,
  type LateSpendOptions,
  bookToEndedCycle,
  reverseGapAnswers,
  endedViewOf,
  isEndedCycle,
} from "./late-spend";
import { owedEarlyFundings } from "./early-funding";
import { promoteNextDraft, type PastCycle } from "./promote-cycle";
import { isFrozenDraft, isSignedDraft } from "./signed-draft";

export interface AuditRecord {
  at: string;
  userId: string;
  action:
    | "sample_budget_generated"
    | "account_code_changed"
    | "account_email_confirmed"
    | "test_receipt_recorded"
    | "account_added"
    | "account_updated"
    | "account_deleted"
    | "category_account_changed"
    | "cycle_signed"
    | "cycle_approved"
    | "account_funded"
    | "funding_source_matched"
    | "cycle_opened"
    | "transaction_recorded"
    | "receipt_held"
    | "income_recorded"
    | "category_created"
    | "week_closed"
    | "exception_claimed"
    | "exception_used"
    | "weekly_plan_published"
    | "anomaly_opened"
    | "anomaly_resolved"
    | "anomaly_closed"
    | "anomaly_answer_recorded"
    | "debt_opened"
    | "debt_written_off"
    | "debt_settled"
    | "cycle_closing"
    | "cycle_closed"
    | "last_week_excess_settled"
    | "plan_cell_edited"
    | "cycle_plan_edited"
    | "category_plan_edited"
    | "transaction_reclassified"
    | "transaction_allocated_by_deadline"
    | "reversal_linked"
    | "reversal_reevaluated"
    | "overspend_recomputed"
    | "balance_gap_reversed"
    | "surplus_corrected"
    | "next_cycle_draft_created"
    | "cycle_became_current"
    | "first_day_moved"
    | "debt_category_moved"
    | "history_seeded";
  detail: Record<string, string | number>;
}

/** Closed history handed to `seedPastCycles` (demo data). */
export interface SeededHistory {
  pastCycles: PastCycle[];
  closedWeeks: SampleBudgetRecord["closedWeeks"];
  transactions: TransactionRecord[];
  /** Overspends of the seeded weeks, so the over-limit list reads them (ids are cycle-unique). */
  overspends?: OverspendRecord[];
  /** The deductions those overspends caused in the following weeks. */
  limitAdjustments?: LimitAdjustment[];
}

export interface SampleBudgetRecord {
  userId: string;
  cycle: BudgetCycle;
  accounts: BankAccount[];
  /**
   * `key` is the stable sample key (for example `future_purchases`); user-created categories have
   * none. `draftAccountKind` is the kind of account a draft category waits for (MW-379).
   */
  categories: (BudgetCategory & {
    key?: string;
    draftAccountKind?: BankAccount["kind"];
    /** Id of the category this one was first copied from; absent on an original category. */
    originId?: string;
  })[];
  audit: AuditRecord[];
  /** False until `cycle.draft_created` was published, so a failed publish is retried. */
  announced: boolean;
  /** `contract.signed` events received for the user (rules owns the contract itself). */
  signedContracts: { contractId: string; cycleId: string }[];
  /** When each contract of `signedContracts` was signed, by contract id. */
  signedTimes?: Record<string, string>;
  /** A signature being stored by `rules`; the draft is locked until it ends or `until`. */
  signing?: { cycleId: string; until: string; pending: number };
  /** False until `cycle.funds_requested` was published, so a failed publish is retried. */
  fundsAnnounced: boolean;
  /** Verified incoming receipts that count as funding of an account (MW-021). */
  fundings: FundingRecord[];
  /** False until `cycle.opened` was published, so a failed publish is retried. */
  openedAnnounced: boolean;
  /** Transactions booked from verified receipts (MW-023); append-only. */
  transactions: TransactionRecord[];
  /** Income pool: refund excess and other unallocated income (spec 10 section 6). */
  incomePool: IncomePoolEntry[];
  /** Receipt legs of own accounts waiting for their pair (internal transfers, spec 10 section 5). */
  pendingLegs: PendingLeg[];
  /** Receipts delivered while the cycle was not running (MW-405); absent on older records. */
  heldReceipts?: HeldReceipt[];
  /** Receipts that answered a test check (`receipt.test_read`); never booked as unknown spend. */
  testReceiptIds?: string[];
  /** Weeks whose close was processed (MW-026): one entry per (cycle, week index). */
  closedWeeks: { cycleId: string; weekIndex: number; endsAt?: string }[];
  /** Overspends found at week close; `announced` flips after `overspend.detected` was published. */
  overspends: OverspendRecord[];
  /** Deductions from a later week's limit, caused by an overspend. */
  limitAdjustments: LimitAdjustment[];
  /** Overspend left from the last week of a cycle, settled later as penalty debt. */
  penaltyDebts: PenaltyDebt[];
  /** Exceptions claimed by the user; funded from the contingency fund at week close (MW-064). */
  exceptionClaims: ExceptionClaim[];
  /** Unknown spend waiting for a category, or resolved by the user's answer (MW-025). */
  anomalies: AnomalyRecord[];
  /** Debt ledger: receivables and payables (spec 10 section 6, MW-061). */
  debts: DebtRecord[];
  /** Planned items of the weekly plan with their issued transfer codes (#304). */
  plannedItems: PlannedItem[];
  /** Week indexes whose planned items were published (#307); a week is published once. */
  publishedPlanWeeks: number[];
  /** The cycle last moved to `closing`; `announced` flips after `cycle.closing` was published. */
  cycleClosing?: { cycleId: string; announced: boolean };
  /** The surplus split of each closed cycle, with the flags of its two events (MW-065). */
  cycleCloses: CycleCloseRecord[];
  /**
   * The cycle before the current one, kept so gap spending, also when its receipt arrives after
   * the current cycle opened, can still be booked to it (spec 10 section 3). Its categories are a snapshot of
   * their ids and short codes. Absent when there is no earlier cycle.
   */
  previousCycle?: PreviousCycleRef;
  /** Closed cycles that a later one replaced, oldest first; absent before the second cycle. */
  pastCycles?: PastCycle[];
  /** Cycle total, week split and week limits; absent on older records (even split). */
  plan?: CyclePlan;
  /**
   * Draft of the cycle after the current one, created in the last week (spec 10 section 3). It
   * stays `draft` until the current cycle is `closed`.
   */
  nextDraft?: NextCycleDraft;
  /**
   * `cycle.draft_created` of a next draft that became the current cycle before its publish
   * succeeded. Kept so the announcement is still owed, once, after promotion.
   */
  unpublishedDraft?: { cycleId: string; sequence: number };
  /** Unlock condition of the penalty savings account; defaults to the end of the first cycle after the trial. */
  penaltySavingsUnlock?: PenaltySavingsUnlock;
  /**
   * Fixed-costs note from setup, shown on the budget sheet. Copied when the sheet is generated,
   * so a later settings edit does not change it (spec 60 section 4). Untrusted user text.
   */
  fixedCostsNote?: string;
}

export interface NextCycleDraft {
  cycle: BudgetCycle;
  categories: SampleBudgetRecord["categories"];
  plan?: CyclePlan;
  /** False until `cycle.draft_created` was published, so a failed publish is retried. */
  announced: boolean;
}

/** A change of plan data made from a sheet cell (ADR 0015); never a booked fact. */
export type PlanEdit = PlanEditBody & {
  /** `next` applies the edit to the draft of the next cycle instead of the current cycle. */
  scope?: "next";
};

type PlanEditBody =
  | { kind: "category_limit"; categoryId: string; limitVnd: number }
  | { kind: "category_name"; categoryId: string; name: string }
  | { kind: "planned_item_amount"; itemId: string; amountVnd: number }
  /** The whole cycle plan (total, split mode, week limits) after a sheet write (B-26). */
  | { kind: "cycle_plan"; plan: CyclePlan }
  /** The whole category list after a sheet write (code, priority, kind, account, add, delete, spread). */
  | {
      kind: "categories_changed";
      categories: SampleBudgetRecord["categories"];
      change: Record<string, string | number>;
    };

export interface PreviousCycleRef {
  id: string;
  state: "closing" | "closed";
  categories: { id: string; shortCode: string }[];
}

export interface IncomePoolEntry {
  id: string;
  amountVnd: number;
  payer: string;
  receivedAt: string;
  /** The transaction that produced the entry (a refund excess). */
  sourceTransactionId: string;
  allocatedCycleId: string | null;
  /** False until `income.recorded` was published, so a failed publish is retried. */
  announced: boolean;
}

export interface PendingLeg {
  receiptId: string;
  bankTransactionRef: string;
  bankAccountId: string;
  direction: "in" | "out";
  amountVnd: number;
  occurredAt: string;
  memo: string;
  /** Who paid; lets a held incoming leg be netted against a purchase read later. */
  counterparty?: string | null;
}

export interface FundingRecord {
  bankAccountId: string;
  bankTransactionRef: string;
  receiptId: string;
  amountVnd: number;
  /** When the bank booked the transfer (UTC), as printed in the email. */
  occurredAt: string;
  /** Text from the email: untrusted data, shown as is. */
  memo: string;
  counterparty: string | null;
  /** The code the service issued and the memo matched. */
  fundingCode: string;
  /** The cycle the receipt funds. */
  cycleId: string;
  /** The outgoing leg from another own account that this receipt answers, once seen. */
  sourceLegRef?: string;
  /** Account and bank time of that leg; its amount equals the funding amount. */
  sourceLeg?: { bankAccountId: string; occurredAt: string };
}

/**
 * Whether the funding receipts of one account in a cycle add up to `requiredVnd`; an account that
 * needs nothing is always funded. A transfer split in several receipts counts once complete.
 */
export function isAccountFunded(
  fundings: readonly Pick<FundingRecord, "cycleId" | "bankAccountId" | "amountVnd">[],
  cycleId: string,
  bankAccountId: string,
  requiredVnd: number,
): boolean {
  if (requiredVnd === 0) return true;
  const received = fundings
    .filter((f) => f.cycleId === cycleId && f.bankAccountId === bankAccountId)
    .reduce((sum, f) => sum + f.amountVnd, 0);
  return received >= requiredVnd;
}

export type FundingSourceLeg = Pick<
  PendingLeg,
  "bankTransactionRef" | "bankAccountId" | "occurredAt"
>;

/** Recomputed closed weeks, or how to compute them from the record being written. */
export type WeekRecomputation =
  readonly WeekRecompute[] | ((record: SampleBudgetRecord) => readonly WeekRecompute[]);

/** Persistence port. A Postgres store must enforce one sample draft per user by unique key. */
export interface SampleBudgetStore {
  find(userId: string): Promise<SampleBudgetRecord | undefined>;
  /** Returns false when a draft for the user already exists (nothing is written then). */
  insertIfAbsent(record: SampleBudgetRecord): Promise<boolean>;
  /**
   * Atomically claims the owed `cycle.draft_created` of the user's draft. Returns undefined
   * when none is owed (already announced) or another delivery holds the claim.
   */
  claimAnnouncement(userId: string): Promise<SampleBudgetRecord | undefined>;
  /** Releases the claim after a failed publish so the next delivery retries. */
  releaseAnnouncementClaim(userId: string): Promise<void>;
  markAnnounced(userId: string): Promise<void>;
  /** Clears the owed announcement of a promoted draft once it was published. */
  clearUnpublishedDraft(userId: string, cycleId: string): Promise<void>;
  /** Changes an account code (normalized upper case) with an audit record. */
  setAccountCode(
    userId: string,
    accountId: string,
    code: string,
    at: Date,
  ): Promise<"ok" | "invalid" | "duplicate" | "not_found">;
  /** Adds, edits or deletes a bank account with its audit records (`account-changes.ts`). */
  addAccount(
    userId: string,
    input: AccountInput & { id: string },
    at: Date,
  ): Promise<AccountChangeResult>;
  updateAccount(
    userId: string,
    accountId: string,
    input: AccountInput,
    at: Date,
  ): Promise<AccountChangeResult>;
  deleteAccount(userId: string, accountId: string, at: Date): Promise<AccountChangeResult>;
  /**
   * Sets `emailNotificationsConfirmed` once, with an audit record. Returns true only when it
   * changed, so a repeat is a no-op.
   */
  confirmAccountEmail(
    userId: string,
    accountId: string,
    at: Date,
    receiptId: string,
  ): Promise<boolean>;
  /** Remembers a signed contract, with an audit record; a repeat is a no-op. */
  recordSignedContract(
    userId: string,
    contractId: string,
    cycleId: string,
    signedAt?: string,
  ): Promise<void>;
  /** Locks the draft `cycleId` until `endSigning` or `until`, while its contract is stored. */
  startSigning(userId: string, cycleId: string, until: string): Promise<void>;
  /** Ends one `startSigning`; with a contract it records the signature in the same step. */
  endSigning(
    userId: string,
    cycleId: string,
    contract: { id: string; signedAt: string } | undefined,
  ): Promise<void>;
  /** Users with a signed cycle that still has to be approved or, funded early, opened. */
  listSettleUsers(): Promise<string[]>;
  /**
   * Atomically moves the user's cycle from `draft` to `awaiting_funds`, stores the commitment
   * and writes an audit record. For the next draft of a `closed` cycle it also makes that draft
   * the current cycle (`promote-cycle.ts`). Anything else changes nothing.
   */
  approveDraft(
    userId: string,
    cycleId: string,
    commitmentId: string,
    at: Date,
  ): Promise<"ok" | "not_draft" | "not_found">;
  markFundsAnnounced(userId: string): Promise<void>;
  /**
   * Stores the draft of the next cycle with an audit record. Returns the stored draft, or
   * undefined when the user has none or already has a next draft (nothing is written then).
   */
  createNextDraft(
    userId: string,
    draft: NextCycleDraft,
    at: Date,
  ): Promise<NextCycleDraft | undefined>;
  markNextDraftAnnounced(userId: string): Promise<void>;
  /**
   * Records a funding receipt with an audit record. A `bankTransactionRef` already recorded for
   * the user is `duplicate` and changes nothing; a cycle not `awaiting_funds` is `not_awaiting`.
   */
  recordFunding(
    userId: string,
    cycleId: string,
    funding: Omit<FundingRecord, "cycleId">,
    at: Date,
  ): Promise<"recorded" | "duplicate" | "not_awaiting">;
  /**
   * Atomically moves `awaiting_funds` to `running` (sets `openedAt`, audit record) when every
   * account in `required` has a funding of at least its `requiredVnd` (zero needs none). A
   * funding a week or more late moves `first_day` forward (`openedFirstDay`, in `timeZone`), with
   * its own audit record; the signed contract terms stay.
   */
  openIfFunded(
    userId: string,
    cycleId: string,
    required: readonly { bankAccountId: string; requiredVnd: number }[],
    at: Date,
    timeZone?: string,
  ): Promise<"opened" | "not_ready" | "not_awaiting">;
  markOpenedAnnounced(userId: string): Promise<void>;
  /**
   * Ties the outgoing leg of an own-account transfer to the funding receipt it paid, with an
   * audit record, and drops it from the pending legs. A funding takes one leg only.
   */
  settleFundingSource(
    userId: string,
    fundingRef: string,
    leg: FundingSourceLeg,
    at: Date,
  ): Promise<void>;
  /** Books spending of a cycle that left `running` (see `applyLateSpend`); atomic. */
  recordLateSpend(
    userId: string,
    txn: TransactionRecord,
    options: LateSpendOptions,
    at: Date,
    newCategory?: BudgetCategory,
  ): Promise<"recorded" | "duplicate" | "not_late">;
  /**
   * Books a transaction with an audit record. A `bankTransactionRef` already booked for the user
   * is `duplicate` and changes nothing; a cycle that is not `running` is `not_running`. A week
   * that already closed is recomputed in the same step.
   */
  recordTransaction(
    userId: string,
    cycleId: string,
    txn: TransactionRecord,
    at: Date,
    options: LateSpendOptions,
    income?: IncomePoolEntry,
    /** A system category created together with the transaction (the bank fees category). */
    newCategory?: BudgetCategory,
  ): Promise<"recorded" | "duplicate" | "not_running">;
  /**
   * Books money returned in a current cycle that need not be `running`: for a purchase still
   * unbooked (`txn.reversalOfRef`), or for a booked one while `running` or `closing`.
   * `purchase_booked` means that purchase was booked meanwhile and nothing changed.
   */
  recordReversal(
    userId: string,
    txn: TransactionRecord,
    at: Date,
    income?: IncomePoolEntry,
  ): Promise<"recorded" | "duplicate" | "not_running" | "purchase_booked">;
  /**
   * Books gap spending to the previous cycle: the current cycle is `awaiting_funds`, or the
   * money left before it opened (spec 10 section 3). Append-only: no existing record of the
   * previous cycle is edited. A `bankTransactionRef` already recorded is `duplicate`; no
   * previous cycle, or a transaction that is not gap spending, is `not_gap`.
   */
  recordGapTransaction(
    userId: string,
    txn: TransactionRecord,
    at: Date,
  ): Promise<"recorded" | "duplicate" | "not_gap">;
  /**
   * Books a reversing entry, with an audit record, for every answered balance gap that receipts
   * booked since explain, and recomputes what that changes (see `reverseGapAnswers` in
   * `late-spend`); one atomic step that changes nothing when repeated.
   */
  reverseGapAnswers(userId: string, options: LateSpendOptions, at: Date): Promise<void>;
  markTransactionAnnounced(userId: string, transactionId: string): Promise<void>;
  markIncomeAnnounced(userId: string, entryId: string): Promise<void>;
  /** Keeps a receipt leg until its pair arrives; the same `bankTransactionRef` is kept once. */
  holdLeg(userId: string, leg: PendingLeg): Promise<void>;
  /**
   * Keeps a receipt the cycle could not book, once, with an audit record. Facts missing from the
   * kept entry, or confirmed facts, are taken from a later call, with another audit record.
   */
  holdReceipt(userId: string, held: HeldReceipt, at: Date): Promise<void>;
  /**
   * Atomically books the legs of an internal transfer (each with an audit record) and drops the
   * pending legs they consume. Legs already booked by `bankTransactionRef` are skipped.
   */
  recordInternalTransfer(
    userId: string,
    cycleId: string,
    txns: TransactionRecord[],
    at: Date,
  ): Promise<"recorded" | "not_running">;
  /** Applies a plan-cell edit and writes one audit record with the old and new value. */
  applyPlanEdit(
    userId: string,
    edit: PlanEdit,
    at: Date,
  ): Promise<"applied" | "not_found" | "locked">;
  /**
   * Stores the planned items of one week with an audit record. A week already published is
   * `already_published` and changes nothing; a cycle that is not `running` is `not_running`.
   */
  publishWeeklyPlan(
    userId: string,
    cycleId: string,
    weekIndex: number,
    items: PlannedItem[],
    at: Date,
  ): Promise<"published" | "already_published" | "not_running">;
  /**
   * Stores an anomaly with an audit record. One anomaly per `receiptId`: a repeat returns the
   * stored one as `duplicate` and writes nothing; a cycle that is not `running` is `not_running`.
   */
  openAnomaly(
    userId: string,
    anomaly: AnomalyRecord,
    at: Date,
  ): Promise<{ result: "opened" | "duplicate"; anomaly: AnomalyRecord } | "not_running">;
  markAnomalyOpenedAnnounced(userId: string, anomalyId: string): Promise<void>;
  /**
   * Atomically resolves an open anomaly: books `txn` (already carrying the chosen category) and
   * writes audit records. A resolved anomaly is `already_resolved` and changes nothing.
   */
  resolveAnomaly(
    userId: string,
    anomalyId: string,
    categoryId: string,
    txn: TransactionRecord,
    at: Date,
    by?: "answer" | "deadline",
    late?: LateSpendOptions,
    /** The system `unclassified` category, created together with the booking (spec 10 section 7). */
    newCategory?: BudgetCategory,
  ): Promise<"resolved" | "already_resolved" | "not_found" | "not_running">;
  /**
   * Keeps the category chosen for an open anomaly that could not be booked yet, with an audit
   * record. A resolved anomaly or the same choice again changes nothing.
   */
  recordAnomalyAnswer(
    userId: string,
    anomalyId: string,
    categoryId: string,
    at: Date,
  ): Promise<void>;
  markAnomalyResolvedAnnounced(userId: string, anomalyId: string): Promise<void>;
  /**
   * Remembers that this receipt answered the test check of the user's own account, so it is never
   * booked as unknown spend. A repeat or an account of another user changes nothing.
   */
  recordTestReceipt(userId: string, accountId: string, receiptId: string, at: Date): Promise<void>;
  /**
   * The users with an open anomaly or a purchase the deadline can book, or with a deadline or close
   * result not yet announced.
   */
  listUnknownDeadlineUsers(): Promise<string[]>;
  /**
   * Atomically books a cash withdrawal or foreign card payment without a category to the `want`
   * list, with its recompute and audit records. False, changing nothing, when it cannot be.
   */
  allocateByDeadline(
    userId: string,
    transactionId: string,
    options: LateSpendOptions,
    at: Date,
  ): Promise<boolean>;
  markAllocationAnnounced(userId: string, transactionId: string): Promise<void>;
  /** The resolved anomalies of all users whose events are not fully published yet. */
  listOwedResolutions(): Promise<{ userId: string; anomalyId: string }[]>;
  /**
   * Atomically resolves, without booking, an open anomaly that no reply can book, with an audit
   * record. An anomaly that is resolved or still bookable is left unchanged, unless the caller
   * gives the reason that forbids booking it (the user rejected the read).
   */
  closeAnomaly(
    userId: string,
    anomalyId: string,
    at: Date,
    forbidden?: "receipt_rejected",
  ): Promise<void>;
  /**
   * Atomically records the close of a week with its overspends, deductions, debts and an audit
   * record. A (cycle, week) already closed returns `duplicate` and writes nothing.
   */
  closeWeek(
    userId: string,
    cycleId: string,
    weekIndex: number,
    outcome: WeekCloseOutcome,
    at: Date,
  ): Promise<"closed" | "duplicate" | "not_running">;
  /** Keeps a week close until the week has ended; a second call for the same event keeps the first. */
  deferWeekClose(deferred: DeferredWeekClose): Promise<void>;
  listDeferredWeekCloses(): Promise<DeferredWeekClose[]>;
  removeDeferredWeekClose(eventId: string): Promise<void>;
  /**
   * Changes the category of an outgoing transaction of the running cycle with an audit record.
   * The same category returns `unchanged` and writes nothing.
   */
  reclassifyTransaction(
    userId: string,
    transactionId: string,
    categoryId: string,
    at: Date,
  ): Promise<
    | { status: "reclassified"; transaction: TransactionRecord; fromCategoryId: string }
    | { status: "unchanged" | "not_found" | "category_not_found" | "not_allowed" }
  >;
  /**
   * Atomically replaces the overspends, deductions and debts of recomputed closed weeks, with one
   * audit record per week. A week that is not closed is skipped. `weeks` is computed from the
   * record inside the same step, so what it funds from the contingency fund is stored with them.
   */
  applyWeekRecompute(
    userId: string,
    cycleId: string,
    weeks: WeekRecomputation,
    at: Date,
    cause: { transactionId: string; fromCategoryId: string; toCategoryId: string },
  ): Promise<void>;
  /** Claims the overspends of the week still owing `overspend.detected`; a claim is held once. */
  claimOverspends(userId: string, cycleId: string, weekIndex: number): Promise<OverspendRecord[]>;
  /** Releases claims after a failed publish so the next delivery retries. */
  releaseOverspendClaims(userId: string, cycleId: string, weekIndex: number): Promise<void>;
  /**
   * Marks the overspend as announced with `excessVnd` and releases its claim. A record replaced
   * meanwhile by one with another excess stays owed.
   */
  markOverspendAnnounced(userId: string, overspendId: string, excessVnd?: number): Promise<void>;
  /**
   * Atomically records an exception claim with an audit record, unless the week closed, the
   * category already has a claim that week, or `quota` non-released claims exist in the cycle.
   */
  claimException(
    userId: string,
    claim: ExceptionClaim,
    quota: number,
    at: Date,
  ): Promise<
    | { result: "claimed"; remaining: number }
    | { result: "not_running" | "week_closed" | "duplicate" | "limit_reached" }
  >;
  /** Claims the applied exceptions of the week still owing `exception.used`; held once. */
  claimExceptionAnnouncements(
    userId: string,
    cycleId: string,
    weekIndex: number,
  ): Promise<ExceptionClaim[]>;
  releaseExceptionClaims(userId: string, cycleId: string, weekIndex: number): Promise<void>;
  /** Like `markOverspendAnnounced`, for the funded amount of an exception. */
  markExceptionAnnounced(userId: string, claimId: string, fundedVnd?: number): Promise<void>;
  /**
   * Demo data only: adds closed earlier cycles with their booked spending and closed weeks, and
   * marks more weeks of the current cycle closed, with one audit record. Nothing is replaced; a
   * second call with the same cycle ids changes nothing. Real cycles reach `pastCycles` through
   * the next-cycle promotion (`promote-cycle.ts`).
   */
  seedPastCycles(userId: string, history: SeededHistory, at: Date): Promise<"seeded" | "not_found">;
  /** Stores a new debt with an audit record. */
  openDebt(userId: string, debt: DebtRecord, at: Date): Promise<"opened" | "not_found">;
  markDebtOpenedAnnounced(userId: string, debtId: string): Promise<void>;
  /** Atomically stores several debts (a shared expense) with one audit record each. */
  openDebts(userId: string, debts: DebtRecord[], at: Date): Promise<"opened" | "not_found">;
  /** Stores an income pool entry that has no transaction yet, with an audit record. */
  recordIncome(userId: string, entry: IncomePoolEntry, at: Date): Promise<"recorded" | "not_found">;
  /**
   * Atomically writes off the open part of a receivable: books `txn` (an expense of its funding
   * category), marks the debt `written_off` and writes an audit record. A debt that is not an
   * open receivable, or whose cycle is not running, changes nothing.
   */
  writeOffDebt(
    userId: string,
    debtId: string,
    txn: TransactionRecord,
    at: Date,
  ): Promise<"written_off" | "not_open" | "not_found" | "not_running">;
  markDebtWrittenOffAnnounced(userId: string, debtId: string): Promise<void>;
  /** Written-off debts whose events were not all published yet. */
  listOwedDebtWriteOffs(): Promise<{ userId: string; debtId: string }[]>;
  /**
   * Atomically marks an open payable as paid in full, with an audit record. No transaction is
   * booked. A debt that is not an open payable changes nothing.
   */
  settleDebt(
    userId: string,
    debtId: string,
    at: Date,
  ): Promise<"settled" | "not_open" | "not_found">;
  /**
   * Atomically closes a `closing` cycle with its surplus allocation and an audit record. A cycle
   * that is already closed returns `duplicate` and writes nothing.
   */
  /** Users with a cycle to move on: `running`, `closing`, or with close events still owed. */
  listCycleCloseUsers(): Promise<string[]>;
  /**
   * Atomically moves the running cycle `cycleId` to `closing`, with an audit record. Anything
   * else is left unchanged.
   */
  startCycleClosing(userId: string, cycleId: string, at: Date): Promise<void>;
  markCycleClosingAnnounced(userId: string): Promise<void>;
  closeCycle(
    userId: string,
    cycleId: string,
    allocate: AllocateSurplus,
    at: Date,
    /** Last-week excess of the cycle: deductions for the next cycle and what stays as debt. */
    settle?: SettleExcess,
    shares?: SurplusShares,
    overspendTerms?: OverspendTerms,
  ): Promise<"closed" | "duplicate" | "not_closing">;
  markCycleCloseAnnounced(
    userId: string,
    cycleId: string,
    event: "surplus" | "cycle",
  ): Promise<void>;
}

/**
 * Who holds an owed event right now. It lives in the process only: a restart releases every
 * claim, so what was not marked published is owed again.
 */
export const createStoreClaims = () => ({
  announcements: new Set<string>(),
  overspends: new Set<string>(),
  exceptions: new Set<string>(),
});
export type StoreClaims = ReturnType<typeof createStoreClaims>;

/** A category name is not part of the signed terms; everything else of the plan is. */
const changesSignedTerms = (edit: PlanEdit): boolean =>
  edit.kind === "cycle_plan" ||
  edit.kind === "category_limit" ||
  edit.kind === "categories_changed";

export class MemorySampleBudgetStore implements SampleBudgetStore {
  constructor(
    private readonly records = new Map<string, SampleBudgetRecord>(),
    private readonly held: StoreClaims = createStoreClaims(),
  ) {}

  async find(userId: string) {
    return this.records.get(userId);
  }

  async insertIfAbsent(record: SampleBudgetRecord) {
    if (this.records.has(record.userId)) return false;
    this.records.set(record.userId, record);
    return true;
  }

  // Synchronous check-and-set: no await between the test and the write.
  async claimAnnouncement(userId: string) {
    const r = this.records.get(userId);
    if (!r || r.announced || this.held.announcements.has(userId)) return undefined;
    this.held.announcements.add(userId);
    return r;
  }

  async releaseAnnouncementClaim(userId: string) {
    this.held.announcements.delete(userId);
  }

  async markAnnounced(userId: string) {
    const r = this.records.get(userId);
    if (r) r.announced = true;
    this.held.announcements.delete(userId);
  }

  async setAccountCode(userId: string, accountId: string, code: string, at: Date) {
    const r = this.records.get(userId);
    const account = r?.accounts.find((a) => a.id === accountId);
    if (!r || !account) return "not_found" as const;
    const next = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(next) || RESERVED_SHORT_CODES.includes(next)) {
      return "invalid" as const;
    }
    if (r.accounts.some((a) => a.id !== accountId && a.code === next)) return "duplicate" as const;
    if (account.code === next) return "ok" as const;
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "account_code_changed",
      detail: { accountId, from: account.code, to: next },
    });
    account.code = next;
    return "ok" as const;
  }

  async addAccount(userId: string, input: AccountInput & { id: string }, at: Date) {
    const r = this.records.get(userId);
    return r ? addAccount(r, input, at) : ({ ok: false, error: "cycle_not_found" } as const);
  }

  async updateAccount(userId: string, accountId: string, input: AccountInput, at: Date) {
    const r = this.records.get(userId);
    if (!r) return { ok: false, error: "account_not_found" } as const;
    return updateAccount(r, accountId, input, at);
  }

  async deleteAccount(userId: string, accountId: string, at: Date) {
    const r = this.records.get(userId);
    if (!r) return { ok: false, error: "account_not_found" } as const;
    return deleteAccount(r, accountId, at);
  }

  async applyPlanEdit(userId: string, edit: PlanEdit, at: Date) {
    const record = this.records.get(userId);
    if (!record) return "not_found" as const;
    if (edit.scope !== "next") {
      if (changesSignedTerms(edit) && isFrozenDraft(record, record.cycle, at)) {
        return "locked" as const;
      }
      return this.applyPlanEditTo(record, userId, edit, at);
    }
    const draft = record.nextDraft;
    if (!draft) return "not_found" as const;
    if (changesSignedTerms(edit) && isFrozenDraft(record, draft.cycle, at)) {
      return "locked" as const;
    }
    // The draft's plan and categories stand in for the record's while the edit runs (synchronous),
    // so one code path edits both and writes the same audit records.
    const kept = { categories: record.categories, plan: record.plan };
    record.categories = draft.categories;
    if (draft.plan) record.plan = draft.plan;
    else delete record.plan;
    try {
      return this.applyPlanEditTo(record, userId, edit, at);
    } finally {
      draft.categories = record.categories;
      if (record.plan) draft.plan = record.plan;
      record.categories = kept.categories;
      if (kept.plan) record.plan = kept.plan;
      else delete record.plan;
    }
  }

  private applyPlanEditTo(r: SampleBudgetRecord, userId: string, edit: PlanEdit, at: Date) {
    const audit = (detail: Record<string, string | number>) =>
      r.audit.push({ at: at.toISOString(), userId, action: "plan_cell_edited", detail });
    if (edit.kind === "cycle_plan") {
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "cycle_plan_edited",
        detail: {
          fromTotalVnd: r.plan?.totalVnd ?? 0,
          toTotalVnd: edit.plan.totalVnd,
          fromWeekSplit: r.plan?.weekSplit ?? "even",
          toWeekSplit: edit.plan.weekSplit,
          fromWeekLimitsVnd: (r.plan?.weekLimitsVnd ?? []).join(","),
          toWeekLimitsVnd: edit.plan.weekLimitsVnd.join(","),
        },
      });
      r.plan = { ...edit.plan, weekLimitsVnd: [...edit.plan.weekLimitsVnd] };
      return "applied" as const;
    }
    if (edit.kind === "categories_changed") {
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "category_plan_edited",
        detail: edit.change,
      });
      r.categories = edit.categories.map((c) => ({ ...c }));
      return "applied" as const;
    }
    if (edit.kind === "planned_item_amount") {
      const item = r.plannedItems.find((i) => i.id === edit.itemId);
      if (!item) return "not_found" as const;
      audit({ field: "amountVnd", entityId: item.id, from: item.amountVnd, to: edit.amountVnd });
      item.amountVnd = edit.amountVnd;
      return "applied" as const;
    }
    const category = r.categories.find((c) => c.id === edit.categoryId);
    if (!category) return "not_found" as const;
    if (edit.kind === "category_limit") {
      audit({
        field: "cycleLimitVnd",
        entityId: category.id,
        from: category.cycleLimitVnd,
        to: edit.limitVnd,
      });
      category.cycleLimitVnd = edit.limitVnd;
    } else {
      audit({ field: "name", entityId: category.id, from: category.name, to: edit.name });
      category.name = edit.name;
    }
    return "applied" as const;
  }

  async confirmAccountEmail(userId: string, accountId: string, at: Date, receiptId: string) {
    const r = this.records.get(userId);
    const account = r?.accounts.find((a) => a.id === accountId);
    if (!r || !account || account.emailNotificationsConfirmed) return false;
    account.emailNotificationsConfirmed = true;
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "account_email_confirmed",
      detail: { accountId, receiptId },
    });
    return true;
  }

  async recordSignedContract(
    userId: string,
    contractId: string,
    cycleId: string,
    signedAt?: string,
  ) {
    const r = this.records.get(userId);
    if (!r) return;
    // The event time stands in until `rules` reports the contract's own.
    if (signedAt) (r.signedTimes ??= {})[contractId] ??= signedAt;
    if (r.signedContracts.some((c) => c.contractId === contractId && c.cycleId === cycleId)) return;
    r.signedContracts.push({ contractId, cycleId });
    r.audit.push({
      at: signedAt ?? new Date(0).toISOString(),
      userId,
      action: "cycle_signed",
      detail: { cycleId, contractId },
    });
  }

  async startSigning(userId: string, cycleId: string, until: string) {
    const r = this.records.get(userId);
    if (!r) return;
    const pending = r.signing?.cycleId === cycleId ? r.signing.pending : 0;
    r.signing = { cycleId, until, pending: pending + 1 };
  }

  async endSigning(
    userId: string,
    cycleId: string,
    contract: { id: string; signedAt: string } | undefined,
  ) {
    if (contract) {
      await this.recordSignedContract(userId, contract.id, cycleId, contract.signedAt);
    }
    const r = this.records.get(userId);
    if (r?.signing?.cycleId !== cycleId) return;
    r.signing.pending -= 1;
    if (r.signing.pending <= 0) delete r.signing;
  }

  async listSettleUsers() {
    return [...this.records.values()]
      .filter((r) => {
        const { cycle, nextDraft } = r;
        if (isSignedDraft(r, cycle) || owedEarlyFundings(r).length > 0) return true;
        if (cycle.state === "closed") return !!nextDraft && isSignedDraft(r, nextDraft.cycle);
        const early = r.fundings.some((f) => f.cycleId === cycle.id);
        if (cycle.state === "awaiting_funds") return !r.fundsAnnounced || early;
        return cycle.state === "running" && !r.openedAnnounced && early;
      })
      .map((r) => r.userId);
  }

  async createNextDraft(userId: string, draft: NextCycleDraft, at: Date) {
    const r = this.records.get(userId);
    if (!r || r.nextDraft) return undefined;
    r.nextDraft = draft;
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "next_cycle_draft_created",
      detail: { cycleId: draft.cycle.id, sequence: draft.cycle.sequence },
    });
    return draft;
  }

  async clearUnpublishedDraft(userId: string, cycleId: string) {
    const r = this.records.get(userId);
    if (r?.unpublishedDraft?.cycleId === cycleId) delete r.unpublishedDraft;
  }

  async markNextDraftAnnounced(userId: string) {
    const r = this.records.get(userId);
    if (r?.nextDraft) r.nextDraft.announced = true;
  }

  async approveDraft(userId: string, cycleId: string, commitmentId: string, at: Date) {
    const r = this.records.get(userId);
    if (r && promoteNextDraft(r, cycleId, commitmentId, at)) return "ok" as const;
    if (!r || r.cycle.id !== cycleId) return "not_found" as const;
    if (r.cycle.state !== "draft") return "not_draft" as const;
    r.cycle.state = "awaiting_funds";
    r.cycle.commitmentId = commitmentId;
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "cycle_approved",
      detail: { cycleId, commitmentId },
    });
    return "ok" as const;
  }

  async markFundsAnnounced(userId: string) {
    const r = this.records.get(userId);
    if (r) r.fundsAnnounced = true;
  }

  async recordFunding(
    userId: string,
    cycleId: string,
    funding: Omit<FundingRecord, "cycleId">,
    at: Date,
  ) {
    const r = this.records.get(userId);
    // The signed next cycle takes its money early (Q-CB); it counts when it becomes current.
    const next = r?.nextDraft?.cycle;
    const early = !!r && next?.id === cycleId && isSignedDraft(r, next);
    if (!r || (!early && (r.cycle.id !== cycleId || r.cycle.state !== "awaiting_funds"))) {
      return "not_awaiting" as const;
    }
    const sameRef = (x: { bankTransactionRef: string }) =>
      x.bankTransactionRef === funding.bankTransactionRef;
    // Before the signature the receipt may have been booked as an internal transfer, which moves
    // no category money, so it can also fund. A refund or a spend booking stands, or the same
    // money would be counted twice.
    const booked = r.transactions.find(sameRef);
    const transferIn = booked?.transactionType === "internal_transfer" && booked.direction === "in";
    if (r.fundings.some(sameRef) || (booked && !transferIn)) return "duplicate" as const;
    // A leg held for its pair is this funding now, so it must not pair again.
    r.pendingLegs = r.pendingLegs.filter((l) => !sameRef(l));
    r.fundings.push({ ...funding, cycleId });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "account_funded",
      detail: {
        cycleId,
        accountId: funding.bankAccountId,
        receiptId: funding.receiptId,
        bankTransactionRef: funding.bankTransactionRef,
        amountVnd: funding.amountVnd,
        occurredAt: funding.occurredAt,
        fundingCode: funding.fundingCode,
        ...(booked ? { bookedTransactionId: booked.id } : {}),
      },
    });
    return "recorded" as const;
  }

  async openIfFunded(
    userId: string,
    cycleId: string,
    required: readonly { bankAccountId: string; requiredVnd: number }[],
    at: Date,
    timeZone?: string,
  ) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId || r.cycle.state !== "awaiting_funds") {
      return "not_awaiting" as const;
    }
    const funded = required.every((q) =>
      isAccountFunded(r.fundings, cycleId, q.bankAccountId, q.requiredVnd),
    );
    if (!funded) return "not_ready" as const;
    const from = r.cycle.firstDay;
    const to = openedFirstDay(from, at, timeZone);
    if (to !== from) {
      r.cycle.firstDay = to;
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "first_day_moved",
        detail: { cycleId, from, to },
      });
    }
    r.cycle.state = "running";
    r.cycle.openedAt = at.toISOString();
    r.audit.push({ at: at.toISOString(), userId, action: "cycle_opened", detail: { cycleId } });
    return "opened" as const;
  }

  async markOpenedAnnounced(userId: string) {
    const r = this.records.get(userId);
    if (r) r.openedAnnounced = true;
  }

  async settleFundingSource(userId: string, fundingRef: string, leg: FundingSourceLeg, at: Date) {
    const { bankTransactionRef: legRef, bankAccountId, occurredAt } = leg;
    const r = this.records.get(userId);
    const funding = r?.fundings.find((f) => f.bankTransactionRef === fundingRef);
    if (!r || !funding || funding.sourceLegRef) return;
    funding.sourceLegRef = legRef;
    funding.sourceLeg = { bankAccountId, occurredAt };
    r.pendingLegs = r.pendingLegs.filter((l) => l.bankTransactionRef !== legRef);
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "funding_source_matched",
      detail: {
        bankTransactionRef: fundingRef,
        sourceLegRef: legRef,
        sourceAccountId: bankAccountId,
        sourceOccurredAt: occurredAt,
      },
    });
  }

  async recordTransaction(
    userId: string,
    cycleId: string,
    txn: TransactionRecord,
    at: Date,
    options: LateSpendOptions,
    income?: IncomePoolEntry,
    newCategory?: BudgetCategory,
  ) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId || r.cycle.state !== "running") {
      return "not_running" as const;
    }
    if (r.transactions.some((t) => t.bankTransactionRef === txn.bankTransactionRef)) {
      return "duplicate" as const;
    }
    if (newCategory && !r.categories.some((c) => c.shortCode === newCategory.shortCode)) {
      r.categories.push({ ...newCategory });
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "category_created",
        detail: { cycleId, categoryId: newCategory.id, shortCode: newCategory.shortCode },
      });
    }
    addSpendToRunningCycle(r, txn, options, at, () => {
      r.transactions.push({ ...txn });
      linkReversals(r, r.transactions.at(-1)!, at);
      const item = txn.plannedItemId
        ? r.plannedItems.find((i) => i.id === txn.plannedItemId)
        : undefined;
      if (item) item.status = txn.reconciliationResult === "matched" ? "matched" : "mismatch";
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "transaction_recorded",
        detail: {
          cycleId,
          transactionId: txn.id,
          receiptId: txn.receiptId,
          bankTransactionRef: txn.bankTransactionRef,
          categoryId: txn.categoryId ?? "",
          amountVnd: txn.amountVnd,
          reconciliationResult: txn.reconciliationResult,
          ...(txn.plannedItemId ? { plannedItemId: txn.plannedItemId } : {}),
        },
      });
      if (income) {
        r.incomePool.push({ ...income });
        r.audit.push({
          at: at.toISOString(),
          userId,
          action: "income_recorded",
          detail: {
            cycleId,
            entryId: income.id,
            transactionId: txn.id,
            amountVnd: income.amountVnd,
          },
        });
      }
    });
    return "recorded" as const;
  }

  // Synchronous check-and-set, so a purchase booked meanwhile is never missed.
  async recordReversal(userId: string, txn: TransactionRecord, at: Date, income?: IncomePoolEntry) {
    const r = this.records.get(userId);
    // Without a pending purchase it restores a booked one, which a closed cycle never takes.
    const stateAllows = !!txn.reversalOfRef || (r && acceptsSettlement(r.cycle.state));
    if (!r || r.cycle.id !== txn.cycleId || !stateAllows) return "not_running" as const;
    if (r.transactions.some((t) => t.bankTransactionRef === txn.bankTransactionRef)) {
      return "duplicate" as const;
    }
    if (r.transactions.some((t) => t.bankTransactionRef === txn.reversalOfRef)) {
      return "purchase_booked" as const;
    }
    r.pendingLegs = r.pendingLegs.filter((l) => l.bankTransactionRef !== txn.bankTransactionRef);
    r.transactions.push({ ...txn });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "transaction_recorded",
      detail: {
        cycleId: txn.cycleId,
        transactionId: txn.id,
        receiptId: txn.receiptId,
        bankTransactionRef: txn.bankTransactionRef,
        categoryId: txn.categoryId ?? "",
        amountVnd: txn.amountVnd,
        reconciliationResult: txn.reconciliationResult,
        ...(txn.reversalOfRef ? { reversalOfRef: txn.reversalOfRef } : {}),
      },
    });
    if (income) {
      r.incomePool.push({ ...income });
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "income_recorded",
        detail: {
          cycleId: txn.cycleId,
          entryId: income.id,
          transactionId: txn.id,
          amountVnd: income.amountVnd,
        },
      });
    }
    return "recorded" as const;
  }

  async recordGapTransaction(userId: string, txn: TransactionRecord, at: Date) {
    const r = this.records.get(userId);
    if (!r || !r.previousCycle || txn.cycleId !== r.previousCycle.id) return "not_gap" as const;
    const awaitingFunds = r.cycle.state === "awaiting_funds";
    if (!awaitingFunds && !isGapSpend(r.cycle, txn)) return "not_gap" as const;
    if (r.transactions.some((t) => t.bankTransactionRef === txn.bankTransactionRef)) {
      return "duplicate" as const;
    }
    r.transactions.push({ ...txn });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "transaction_recorded",
      detail: {
        cycleId: txn.cycleId,
        transactionId: txn.id,
        receiptId: txn.receiptId,
        bankTransactionRef: txn.bankTransactionRef,
        categoryId: txn.categoryId ?? "",
        amountVnd: txn.amountVnd,
        reconciliationResult: txn.reconciliationResult,
        ...(awaitingFunds ? { awaitingFunds: 1 } : { beforeOpening: 1 }),
      },
    });
    return "recorded" as const;
  }

  // Synchronous check-and-set: the booking and what follows from it are one change.
  async recordLateSpend(
    userId: string,
    txn: TransactionRecord,
    options: LateSpendOptions,
    at: Date,
    newCategory?: BudgetCategory,
  ) {
    const r = this.records.get(userId);
    if (!r) return "not_late" as const;
    if (r.transactions.some((t) => t.bankTransactionRef === txn.bankTransactionRef)) {
      return "duplicate" as const;
    }
    return applyLateSpend(r, txn, options, at, newCategory)
      ? ("recorded" as const)
      : ("not_late" as const);
  }

  async reverseGapAnswers(userId: string, options: LateSpendOptions, at: Date) {
    const r = this.records.get(userId);
    if (r) reverseGapAnswers(r, options, at);
  }

  async markIncomeAnnounced(userId: string, entryId: string) {
    const entry = this.records.get(userId)?.incomePool.find((e) => e.id === entryId);
    if (entry) entry.announced = true;
  }

  async holdLeg(userId: string, leg: PendingLeg) {
    const r = this.records.get(userId);
    if (!r || r.pendingLegs.some((l) => l.bankTransactionRef === leg.bankTransactionRef)) return;
    r.pendingLegs.push({ ...leg });
  }

  async holdReceipt(userId: string, held: HeldReceipt, at: Date) {
    const r = this.records.get(userId);
    const ref = held.facts?.bankTransactionRef;
    if (!r) return;
    const kept = (r.heldReceipts ??= []);
    const existing = kept.find((h) =>
      sameReceipt(h, { receiptId: held.receiptId, bankTransactionRef: ref }),
    );
    if (existing) {
      // `receipt.parsed` after `receipt.unknown`: its facts are added or replace the read, once.
      const confirms = held.confirmed === true && !existing.confirmed;
      if (held.failed && !existing.failed) existing.failed = true;
      if (!confirms && (existing.facts || !held.facts)) return;
      if (held.facts) existing.facts = held.facts;
      if (confirms) existing.confirmed = true;
    } else kept.push({ ...held });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "receipt_held",
      detail: {
        cycleId: held.cycleId,
        cycleState: held.cycleState,
        receiptId: held.receiptId,
        ...(held.confirmed ? { confirmed: 1 } : {}),
        ...(held.facts
          ? {
              bankTransactionRef: held.facts.bankTransactionRef,
              amountVnd: held.facts.amountVnd,
            }
          : {}),
      },
    });
  }

  async recordInternalTransfer(
    userId: string,
    cycleId: string,
    txns: TransactionRecord[],
    at: Date,
  ) {
    const r = this.records.get(userId);
    // Money moves between own accounts before the cycle opens too (MW-346).
    if (
      !r ||
      r.cycle.id !== cycleId ||
      (r.cycle.state !== "running" && r.cycle.state !== "awaiting_funds")
    ) {
      return "not_running" as const;
    }
    for (const txn of txns) {
      if (r.transactions.some((t) => t.bankTransactionRef === txn.bankTransactionRef)) continue;
      r.transactions.push({ ...txn });
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "transaction_recorded",
        detail: {
          cycleId,
          transactionId: txn.id,
          receiptId: txn.receiptId,
          bankTransactionRef: txn.bankTransactionRef,
          amountVnd: txn.amountVnd,
          reconciliationResult: txn.reconciliationResult,
        },
      });
    }
    const booked = new Set(txns.map((t) => t.bankTransactionRef));
    r.pendingLegs = r.pendingLegs.filter((l) => !booked.has(l.bankTransactionRef));
    return "recorded" as const;
  }

  async publishWeeklyPlan(
    userId: string,
    cycleId: string,
    weekIndex: number,
    items: PlannedItem[],
    at: Date,
  ) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId || r.cycle.state !== "running") {
      return "not_running" as const;
    }
    if (r.publishedPlanWeeks.includes(weekIndex)) return "already_published" as const;
    r.publishedPlanWeeks.push(weekIndex);
    r.plannedItems.push(...items.map((i) => ({ ...i })));
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "weekly_plan_published",
      detail: { cycleId, weekIndex, itemCount: items.length },
    });
    return "published" as const;
  }

  async markTransactionAnnounced(userId: string, transactionId: string) {
    const txn = this.records.get(userId)?.transactions.find((t) => t.id === transactionId);
    if (txn) txn.announced = true;
  }

  async openAnomaly(userId: string, anomaly: AnomalyRecord, at: Date) {
    const r = this.records.get(userId);
    const existing = r?.anomalies.find((a) => a.receiptId === anomaly.receiptId);
    if (existing) return { result: "duplicate" as const, anomaly: { ...existing } };
    const takesIt =
      r &&
      (anomaly.lateBooking
        ? isEndedCycle(r, anomaly.cycleId)
        : r.cycle.id === anomaly.cycleId && r.cycle.state === "running");
    if (!r || !takesIt) return "not_running" as const;
    r.anomalies.push({ ...anomaly });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "anomaly_opened",
      detail: {
        anomalyId: anomaly.id,
        receiptId: anomaly.receiptId,
        kind: anomaly.kind,
        amountVnd: anomaly.receipt.amountVnd,
      },
    });
    netHeldReversals(r, anomaly, at);
    return { result: "opened" as const, anomaly: { ...anomaly } };
  }

  async markAnomalyOpenedAnnounced(userId: string, anomalyId: string) {
    const a = this.records.get(userId)?.anomalies.find((x) => x.id === anomalyId);
    if (a) a.openedAnnounced = true;
  }

  // Synchronous check-and-set: no await between the state test and the writes.
  async resolveAnomaly(
    userId: string,
    anomalyId: string,
    categoryId: string,
    txn: TransactionRecord,
    at: Date,
    by: "answer" | "deadline" = "answer",
    late?: LateSpendOptions,
    newCategory?: BudgetCategory,
  ) {
    const r = this.records.get(userId);
    const a = r?.anomalies.find((x) => x.id === anomalyId);
    if (!r || !a) return "not_found" as const;
    if (a.state === "resolved") return "already_resolved" as const;
    const ended = a.lateBooking ? endedViewOf(r, a.cycleId) : undefined;
    if (a.lateBooking) {
      if (!ended || !late) return "not_running" as const;
    } else if (r.cycle.id !== a.cycleId || !acceptsSettlement(r.cycle.state)) {
      return "not_running" as const;
    }
    if (r.testReceiptIds?.includes(a.receiptId)) return "not_running" as const;
    if (r.transactions.some((t) => t.bankTransactionRef === txn.bankTransactionRef)) {
      return "already_resolved" as const;
    }
    // Only the running cycle takes a new category; the ended ones keep their snapshot.
    if (newCategory && !ended && !r.categories.some((c) => c.shortCode === newCategory.shortCode)) {
      r.categories.push({ ...newCategory });
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "category_created",
        detail: {
          cycleId: a.cycleId,
          categoryId: newCategory.id,
          shortCode: newCategory.shortCode,
        },
      });
    }
    a.state = "resolved";
    if (by === "deadline") a.resolvedByDeadline = true;
    a.resolvedCategoryId = categoryId;
    a.transactionId = txn.id;
    // Booking, recompute and surplus correction stay one change with the resolution.
    if (ended && late) bookToEndedCycle(r, ended, txn, late, at);
    else {
      const book = () => {
        r.transactions.push({ ...txn });
        r.audit.push({
          at: at.toISOString(),
          userId,
          action: "transaction_recorded",
          detail: {
            cycleId: txn.cycleId,
            transactionId: txn.id,
            receiptId: txn.receiptId,
            bankTransactionRef: txn.bankTransactionRef,
            categoryId,
            amountVnd: txn.amountVnd,
          },
        });
        linkReversals(r, r.transactions.at(-1)!, at);
      };
      if (late) addSpendToRunningCycle(r, txn, late, at, book);
      else book();
    }
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "anomaly_resolved",
      detail: { anomalyId, categoryId, transactionId: txn.id, by },
    });
    return "resolved" as const;
  }

  async recordAnomalyAnswer(userId: string, anomalyId: string, categoryId: string, at: Date) {
    const r = this.records.get(userId);
    const a = r?.anomalies.find((x) => x.id === anomalyId);
    if (!r || !a || a.state !== "open" || a.answeredCategoryId === categoryId) return;
    a.answeredCategoryId = categoryId;
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "anomaly_answer_recorded",
      detail: { anomalyId, categoryId },
    });
  }

  // Synchronous check-and-set, like `resolveAnomaly`.
  async closeAnomaly(userId: string, anomalyId: string, at: Date, forbidden?: "receipt_rejected") {
    const r = this.records.get(userId);
    const a = r?.anomalies.find((x) => x.id === anomalyId);
    if (!r || !a || a.state !== "open") return;
    const reason = forbidden ?? unbookableReason(r, a);
    if (!reason) return;
    a.state = "resolved";
    a.closedReason = reason;
    if (reason === "receipt_rejected") reevaluateReversals(r, a, at);
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "anomaly_closed",
      detail: {
        anomalyId,
        cycleId: a.cycleId,
        reason,
        bankTransactionRef: a.receipt.bankTransactionRef,
        amountVnd: a.receipt.amountVnd,
      },
    });
  }

  async recordTestReceipt(userId: string, accountId: string, receiptId: string, at: Date) {
    const r = this.records.get(userId);
    if (!r?.accounts.some((a) => a.id === accountId)) return;
    if (r.testReceiptIds?.includes(receiptId)) return;
    r.testReceiptIds = [...(r.testReceiptIds ?? []), receiptId];
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "test_receipt_recorded",
      detail: { accountId, receiptId },
    });
  }

  async listUnknownDeadlineUsers() {
    return [...this.records.values()]
      .filter(
        (r) =>
          r.anomalies.some(
            (a) =>
              a.state === "open" ||
              (!a.resolvedAnnounced && (a.resolvedByDeadline || a.closedReason !== undefined)),
          ) || r.transactions.some((t) => t.allocationAnnounced === false || canBeAllocated(r, t)),
      )
      .map((r) => r.userId);
  }

  // Synchronous check-and-set: the test and the writes are one change.
  async allocateByDeadline(
    userId: string,
    transactionId: string,
    options: LateSpendOptions,
    at: Date,
  ) {
    const r = this.records.get(userId);
    return r ? applyDeadlineAllocation(r, transactionId, options, at) : false;
  }

  async markAllocationAnnounced(userId: string, transactionId: string) {
    const t = this.records.get(userId)?.transactions.find((x) => x.id === transactionId);
    if (t) t.allocationAnnounced = true;
  }

  async listOwedResolutions() {
    return [...this.records.values()].flatMap((r) =>
      r.anomalies
        .filter((a) => a.state === "resolved" && !a.resolvedAnnounced)
        .map((a) => ({ userId: r.userId, anomalyId: a.id })),
    );
  }

  async markAnomalyResolvedAnnounced(userId: string, anomalyId: string) {
    const a = this.records.get(userId)?.anomalies.find((x) => x.id === anomalyId);
    if (a) a.resolvedAnnounced = true;
  }

  private readonly deferredWeekCloses = new Map<string, DeferredWeekClose>();

  async deferWeekClose(deferred: DeferredWeekClose) {
    const { id } = deferred.event;
    if (!this.deferredWeekCloses.has(id)) this.deferredWeekCloses.set(id, deferred);
  }

  async listDeferredWeekCloses() {
    return [...this.deferredWeekCloses.values()];
  }

  async removeDeferredWeekClose(eventId: string) {
    this.deferredWeekCloses.delete(eventId);
  }

  async closeWeek(
    userId: string,
    cycleId: string,
    weekIndex: number,
    outcome: WeekCloseOutcome,
    at: Date,
  ) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId || r.cycle.state !== "running") {
      return "not_running" as const;
    }
    if (r.closedWeeks.some((w) => w.cycleId === cycleId && w.weekIndex === weekIndex)) {
      return "duplicate" as const;
    }
    r.closedWeeks.push({ cycleId, weekIndex, ...(outcome.endsAt && { endsAt: outcome.endsAt }) });
    // Claims of the week are settled with the close: funded ones debit the contingency fund.
    for (const c of r.exceptionClaims) {
      if (c.cycleId !== cycleId || c.weekIndex !== weekIndex || c.state !== "claimed") continue;
      const applied = outcome.exceptions.find((e) => e.categoryId === c.categoryId);
      if (applied) {
        c.state = "applied";
        c.fundedVnd = applied.fundedVnd;
        r.audit.push({
          at: at.toISOString(),
          userId,
          action: "exception_used",
          detail: {
            claimId: c.id,
            cycleId,
            weekIndex,
            categoryId: c.categoryId,
            fundedVnd: applied.fundedVnd,
          },
        });
      } else {
        c.state = "released";
      }
    }
    r.overspends.push(...outcome.overspends.map((o) => ({ ...o })));
    r.limitAdjustments.push(...outcome.adjustments.map((a) => ({ ...a })));
    r.penaltyDebts.push(...outcome.debts.map((d) => ({ ...d })));
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "week_closed",
      detail: {
        cycleId,
        weekIndex,
        overspends: outcome.overspends.length,
        deductedVnd: outcome.adjustments.reduce((sum, a) => sum + a.deductionVnd, 0),
        debtVnd: outcome.debts.reduce((sum, d) => sum + d.amountVnd, 0),
      },
    });
    return "closed" as const;
  }

  async reclassifyTransaction(userId: string, transactionId: string, categoryId: string, at: Date) {
    const r = this.records.get(userId);
    const txn = r?.transactions.find((t) => t.id === transactionId);
    if (!r || !txn) return { status: "not_found" as const };
    if (!r.categories.some((c) => c.id === categoryId)) {
      return { status: "category_not_found" as const };
    }
    // A foreign card payment or cash withdrawal is booked with no category; assigning the first
    // one is not a correction, so it is also allowed while the cycle is closing.
    const first = awaitsCategory(txn);
    const stateAllows = first ? acceptsSettlement(r.cycle.state) : r.cycle.state === "running";
    if (
      !stateAllows ||
      txn.cycleId !== r.cycle.id ||
      txn.direction !== "out" ||
      (txn.categoryId === null && !first)
    ) {
      return { status: "not_allowed" as const };
    }
    if (txn.categoryId === categoryId) return { status: "unchanged" as const };
    const fromCategoryId = txn.categoryId ?? "";
    txn.categoryId = categoryId;
    // Its refunds move with it, or they would no longer restore the spending they reverse.
    for (const refund of r.transactions) {
      if (refund.refundOfTransactionId === transactionId && refund.cycleId === r.cycle.id) {
        refund.categoryId = categoryId;
      }
    }
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "transaction_reclassified",
      detail: { cycleId: r.cycle.id, transactionId, fromCategoryId, toCategoryId: categoryId },
    });
    return { status: "reclassified" as const, transaction: { ...txn }, fromCategoryId };
  }

  async applyWeekRecompute(
    userId: string,
    cycleId: string,
    weeks: WeekRecomputation,
    at: Date,
    cause: { transactionId: string; fromCategoryId: string; toCategoryId: string },
  ) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId) return;
    for (const w of typeof weeks === "function" ? weeks(r) : weeks) {
      if (!r.closedWeeks.some((c) => c.cycleId === cycleId && c.weekIndex === w.weekIndex)) {
        continue;
      }
      r.overspends = r.overspends.filter(
        (o) => !(o.cycleId === cycleId && o.weekIndex === w.weekIndex),
      );
      r.overspends.push(...w.outcome.overspends.map((o) => ({ ...o })));
      if (w.weekIndex >= r.cycle.weeks) {
        r.penaltyDebts = r.penaltyDebts.filter((d) => d.cycleId !== cycleId);
        r.penaltyDebts.push(...w.outcome.debts.map((d) => ({ ...d })));
      } else {
        // Adjustments carry no cycle id; the category ids tell this cycle's from earlier ones.
        const current = new Set(r.categories.map((c) => c.id));
        r.limitAdjustments = r.limitAdjustments.filter(
          (a) => a.weekIndex !== w.weekIndex + 1 || !current.has(a.categoryId),
        );
        r.limitAdjustments.push(...w.outcome.adjustments.map((a) => ({ ...a })));
      }
      r.audit.push({
        at: at.toISOString(),
        userId,
        action: "overspend_recomputed",
        detail: {
          cycleId,
          weekIndex: w.weekIndex,
          ...cause,
          excessBeforeVnd: w.excessBeforeVnd,
          excessAfterVnd: w.excessAfterVnd,
          deductionBeforeVnd: w.deductionBeforeVnd,
          deductionAfterVnd: w.deductionAfterVnd,
        },
      });
    }
  }

  // Synchronous check-and-set: no await between the test and the write.
  async claimOverspends(userId: string, cycleId: string, weekIndex: number) {
    const r = this.records.get(userId);
    if (!r) return [];
    const owed = r.overspends.filter(
      (o) =>
        o.cycleId === cycleId &&
        o.weekIndex === weekIndex &&
        !o.announced &&
        !this.held.overspends.has(o.id),
    );
    for (const o of owed) this.held.overspends.add(o.id);
    return owed;
  }

  async releaseOverspendClaims(userId: string, cycleId: string, weekIndex: number) {
    const r = this.records.get(userId);
    for (const o of r?.overspends ?? []) {
      if (o.cycleId === cycleId && o.weekIndex === weekIndex) this.held.overspends.delete(o.id);
    }
  }

  async markOverspendAnnounced(userId: string, overspendId: string, excessVnd?: number) {
    const r = this.records.get(userId);
    const o = r?.overspends.find((x) => x.id === overspendId);
    if (o && (excessVnd === undefined || o.excessVnd === excessVnd)) {
      o.announced = true;
      // An excess of 0 only says the overspend is gone: once said, nothing is left of it.
      if (o.excessVnd === 0) r!.overspends = r!.overspends.filter((x) => x !== o);
    }
    // A later recompute may owe the same overspend again, with a higher excess.
    this.held.overspends.delete(overspendId);
  }

  // Synchronous check-and-set: no await between the tests and the write.
  async claimException(userId: string, claim: ExceptionClaim, quota: number, at: Date) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== claim.cycleId || r.cycle.state !== "running") {
      return { result: "not_running" as const };
    }
    if (r.closedWeeks.some((w) => w.cycleId === claim.cycleId && w.weekIndex === claim.weekIndex)) {
      return { result: "week_closed" as const };
    }
    const live = r.exceptionClaims.filter(
      (c) => c.cycleId === claim.cycleId && c.state !== "released",
    );
    if (live.some((c) => c.weekIndex === claim.weekIndex && c.categoryId === claim.categoryId)) {
      return { result: "duplicate" as const };
    }
    if (live.length >= quota) return { result: "limit_reached" as const };
    r.exceptionClaims.push({ ...claim });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "exception_claimed",
      detail: {
        claimId: claim.id,
        cycleId: claim.cycleId,
        weekIndex: claim.weekIndex,
        categoryId: claim.categoryId,
      },
    });
    return { result: "claimed" as const, remaining: quota - live.length - 1 };
  }

  async claimExceptionAnnouncements(userId: string, cycleId: string, weekIndex: number) {
    const owed = (this.records.get(userId)?.exceptionClaims ?? []).filter(
      (c) =>
        c.cycleId === cycleId &&
        c.weekIndex === weekIndex &&
        c.state === "applied" &&
        c.fundedVnd > 0 &&
        !c.announced &&
        !this.held.exceptions.has(c.id),
    );
    for (const c of owed) this.held.exceptions.add(c.id);
    return owed.map((c) => ({ ...c }));
  }

  async releaseExceptionClaims(userId: string, cycleId: string, weekIndex: number) {
    for (const c of this.records.get(userId)?.exceptionClaims ?? []) {
      if (c.cycleId === cycleId && c.weekIndex === weekIndex) {
        this.held.exceptions.delete(c.id);
      }
    }
  }

  async markExceptionAnnounced(userId: string, claimId: string, fundedVnd?: number) {
    const c = this.records.get(userId)?.exceptionClaims.find((x) => x.id === claimId);
    if (c && (fundedVnd === undefined || c.fundedVnd === fundedVnd)) c.announced = true;
    this.held.exceptions.delete(claimId);
  }

  async seedPastCycles(userId: string, history: SeededHistory, at: Date) {
    const r = this.records.get(userId);
    if (!r) return "not_found" as const;
    const known = new Set((r.pastCycles ?? []).map((p) => p.cycle.id));
    const fresh = history.pastCycles.filter((p) => !known.has(p.cycle.id));
    // Earlier cycles come first: `pastCycles` is oldest first.
    r.pastCycles = [...fresh.map((p) => structuredClone(p)), ...(r.pastCycles ?? [])];
    const freshIds = new Set(fresh.map((p) => p.cycle.id));
    const seenWeek = (w: { cycleId: string; weekIndex: number }) =>
      r.closedWeeks.some((c) => c.cycleId === w.cycleId && c.weekIndex === w.weekIndex);
    for (const week of history.closedWeeks) if (!seenWeek(week)) r.closedWeeks.push({ ...week });
    for (const t of history.transactions) {
      if (freshIds.has(t.cycleId)) r.transactions.push({ ...t });
    }
    const adjustedCategories = new Set(
      (history.overspends ?? []).filter((o) => freshIds.has(o.cycleId)).map((o) => o.categoryId),
    );
    for (const o of history.overspends ?? []) {
      if (freshIds.has(o.cycleId)) r.overspends.push({ ...o });
    }
    for (const a of history.limitAdjustments ?? []) {
      if (adjustedCategories.has(a.categoryId)) r.limitAdjustments.push({ ...a });
    }
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "history_seeded",
      detail: { cycles: fresh.length, weeks: history.closedWeeks.length },
    });
    return "seeded" as const;
  }

  async openDebt(userId: string, debt: DebtRecord, at: Date) {
    const r = this.records.get(userId);
    if (!r) return "not_found" as const;
    r.debts.push({ ...debt });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "debt_opened",
      detail: {
        debtId: debt.id,
        kind: debt.kind,
        amountVnd: debt.amountVnd,
        dueAt: debt.dueAt ?? "",
      },
    });
    return "opened" as const;
  }

  async openDebts(userId: string, debts: DebtRecord[], at: Date) {
    if (!this.records.has(userId)) return "not_found" as const;
    for (const debt of debts) await this.openDebt(userId, debt, at);
    return "opened" as const;
  }

  async recordIncome(userId: string, entry: IncomePoolEntry, at: Date) {
    const r = this.records.get(userId);
    if (!r) return "not_found" as const;
    r.incomePool.push({ ...entry });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "income_recorded",
      detail: { cycleId: r.cycle.id, entryId: entry.id, amountVnd: entry.amountVnd },
    });
    return "recorded" as const;
  }

  async markDebtOpenedAnnounced(userId: string, debtId: string) {
    const d = this.records.get(userId)?.debts.find((x) => x.id === debtId);
    if (d) d.openedAnnounced = true;
  }

  async writeOffDebt(userId: string, debtId: string, txn: TransactionRecord, at: Date) {
    const r = this.records.get(userId);
    const debt = r?.debts.find((d) => d.id === debtId);
    if (!r || !debt) return "not_found" as const;
    if (r.cycle.id !== txn.cycleId || r.cycle.state !== "running") return "not_running" as const;
    if (
      debt.kind !== "receivable" ||
      (debt.state !== "open" && debt.state !== "partially_settled")
    ) {
      return "not_open" as const;
    }
    r.transactions.push({ ...txn });
    debt.state = "written_off";
    debt.writeOffTransactionId = txn.id;
    debt.writtenOffAnnounced = false;
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "debt_written_off",
      detail: {
        debtId,
        transactionId: txn.id,
        amountVnd: txn.amountVnd,
        categoryId: txn.categoryId ?? "",
      },
    });
    return "written_off" as const;
  }

  async markDebtWrittenOffAnnounced(userId: string, debtId: string) {
    const d = this.records.get(userId)?.debts.find((x) => x.id === debtId);
    if (d) d.writtenOffAnnounced = true;
  }

  async listOwedDebtWriteOffs() {
    return [...this.records].flatMap(([userId, r]) =>
      r.debts
        .filter((d) => d.state === "written_off" && d.writtenOffAnnounced === false)
        .map((d) => ({ userId, debtId: d.id })),
    );
  }

  async settleDebt(userId: string, debtId: string, at: Date) {
    const r = this.records.get(userId);
    const debt = r?.debts.find((d) => d.id === debtId);
    if (!r || !debt) return "not_found" as const;
    if (debt.kind !== "payable" || (debt.state !== "open" && debt.state !== "partially_settled")) {
      return "not_open" as const;
    }
    const amountVnd = debt.amountVnd - debt.settledVnd;
    debt.settledVnd = debt.amountVnd;
    debt.state = "settled";
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "debt_settled",
      detail: { debtId, amountVnd },
    });
    return "settled" as const;
  }

  async listCycleCloseUsers() {
    return [...this.records.values()]
      .filter(
        (r) =>
          r.cycle.state === "running" ||
          r.cycle.state === "closing" ||
          r.cycleCloses.some((c) => !c.surplusAnnounced || !c.cycleAnnounced),
      )
      .map((r) => r.userId);
  }

  async startCycleClosing(userId: string, cycleId: string, at: Date) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId || r.cycle.state !== "running") return;
    r.cycle.state = "closing";
    r.cycleClosing = { cycleId, announced: false };
    r.audit.push({ at: at.toISOString(), userId, action: "cycle_closing", detail: { cycleId } });
  }

  async markCycleClosingAnnounced(userId: string) {
    const closing = this.records.get(userId)?.cycleClosing;
    if (closing) closing.announced = true;
  }

  async closeCycle(
    userId: string,
    cycleId: string,
    allocate: AllocateSurplus,
    at: Date,
    settle?: SettleExcess,
    shares?: SurplusShares,
    overspendTerms?: OverspendTerms,
  ) {
    const r = this.records.get(userId);
    if (!r || r.cycle.id !== cycleId) return "not_closing" as const;
    if (r.cycleCloses.some((c) => c.cycleId === cycleId)) return "duplicate" as const;
    if (r.cycle.state !== "closing") return "not_closing" as const;
    const allocation = allocate(r);
    r.cycle.state = "closed";
    r.cycle.closedAt = at.toISOString();
    let carriedExcess: PenaltyDebt[] = [];
    if (settle) {
      const settlement = settle(r);
      const owed = r.penaltyDebts.filter((d) => d.cycleId === cycleId);
      if (owed.length > 0) {
        const kept = new Set(settlement.remainingDebts.map((d) => d.categoryId));
        carriedExcess = owed.filter((d) => !kept.has(d.categoryId)).map((d) => ({ ...d }));
        r.penaltyDebts = [
          ...r.penaltyDebts.filter((d) => d.cycleId !== cycleId),
          ...settlement.remainingDebts.map((d) => ({ ...d })),
        ];
        r.limitAdjustments.push(...settlement.adjustments.map((a) => ({ ...a })));
        r.audit.push({
          at: at.toISOString(),
          userId,
          action: "last_week_excess_settled",
          detail: {
            cycleId,
            deductedVnd: settlement.adjustments.reduce((sum, a) => sum + a.deductionVnd, 0),
            debtVnd: settlement.remainingDebts.reduce((sum, d) => sum + d.amountVnd, 0),
          },
        });
      }
    }
    r.cycleCloses.push({
      cycleId,
      allocation: { ...allocation },
      closedAt: at.toISOString(),
      surplusAnnounced: false,
      cycleAnnounced: false,
      ...(carriedExcess.length > 0 ? { carriedExcess } : {}),
      ...(shares ? { shares: { ...shares } } : {}),
      ...(overspendTerms ? { overspendTerms: { ...overspendTerms } } : {}),
    });
    r.audit.push({
      at: at.toISOString(),
      userId,
      action: "cycle_closed",
      detail: {
        cycleId,
        totalVnd: allocation.totalVnd,
        savingsVnd: allocation.savingsVnd,
        futurePurchasesVnd: allocation.futurePurchasesVnd,
        remainderVnd: allocation.remainderVnd,
        remainderTarget: allocation.remainderTarget,
      },
    });
    return "closed" as const;
  }

  async markCycleCloseAnnounced(userId: string, cycleId: string, event: "surplus" | "cycle") {
    const c = this.records.get(userId)?.cycleCloses.find((x) => x.cycleId === cycleId);
    if (!c) return;
    if (event === "surplus") c.surplusAnnounced = true;
    else c.cycleAnnounced = true;
  }

  /** Sync helpers for tests. */
  get(userId: string) {
    return this.records.get(userId);
  }

  count() {
    return this.records.size;
  }
}

export interface OnboardingDeps {
  store: SampleBudgetStore;
  locale: Locale;
  now: () => Date;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  /** Reads the user's settings (identity); missing or invalid keys fall back to registry defaults. */
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /** Override of the sample ratios. */
  template?: readonly SampleCategoryTemplate[];
  /** Number of the generated cycle; 1 by default, the demo seed shows a later one. */
  sequence?: number;
  /**
   * Creates one made-up account per kind, for the demo seed and tests. A real user gets none:
   * their draft categories wait for the accounts they enter (MW-379).
   */
  sampleAccounts?: boolean | readonly SampleAccountTemplate[];
}

/** One made-up account of the demo, with its own code, name and number. */
export interface SampleAccountTemplate {
  kind: BankAccount["kind"];
  code: string;
  name: string;
  accountNumber: string;
  /** Bank-mail settings instead of the sample ones; both are empty for an account without mail. */
  mailSender?: string;
  mailSubjectKeyword?: string;
}

const ACCOUNT_CODES = { spending: "MAIN", savings: "SAV", penalty_savings: "PEN" } as const;

/**
 * Handles `onboarding.step_completed`. On step `qa_templates` (skipped or not) it creates the
 * sample budget draft once per user. Redelivery is safe; a failed publish is retried.
 */
export function createOnboardingHandler(deps: OnboardingDeps) {
  const pick = <T>(
    values: Partial<Record<SettingKey, unknown>>,
    key: SettingKey,
    ok: (v: unknown) => v is T,
  ): T => {
    const v = values[key];
    return ok(v) ? v : (SETTINGS[key].default as T);
  };
  const isWeekSplit = (v: unknown): v is WeekSplit => v === "even" || v === "manual";
  const isPosInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
  return async function onOnboardingStepCompleted(event: EventEnvelope): Promise<void> {
    if (event.type !== "onboarding.step_completed") return;
    const { step } = (event as EventEnvelope<"onboarding.step_completed">).payload;
    if (step !== "qa_templates") return;
    const userId = event.userId;

    let record = await deps.store.find(userId);
    if (!record) {
      record = buildRecord(userId, (await deps.readSettings?.(userId)) ?? {});
      const inserted = await deps.store.insertIfAbsent(record);
      if (!inserted) record = await deps.store.find(userId);
    }
    if (!record) return;
    const owed = await deps.store.claimAnnouncement(userId);
    if (!owed) return;

    try {
      await deps.publish({
        id: deps.newId(),
        type: "cycle.draft_created",
        occurredAt: deps.now().toISOString(),
        userId,
        schemaVersion: event.schemaVersion,
        payload: { cycleId: owed.cycle.id, sequence: owed.cycle.sequence },
      } as EventEnvelope);
    } catch (err) {
      await deps.store.releaseAnnouncementClaim(userId);
      throw err;
    }
    await deps.store.markAnnounced(userId);
  };

  function buildRecord(
    userId: string,
    values: Partial<Record<SettingKey, unknown>>,
  ): SampleBudgetRecord {
    const total = firstCycleTotalVnd(values);
    const weeks = pick(values, "budget.cycle_weeks", isPosInt);
    const draft = buildSampleBudget({
      totalVnd: total,
      roundingVnd: pick(values, "budget.weekly_limit_rounding_vnd", isPosInt),
      template: deps.template,
    });
    const weekSplit = pick(values, "budget.week_split", isWeekSplit);
    // A new draft always starts from the even split; hand-entered limits come from the user later.
    const plan: CyclePlan = {
      totalVnd: total,
      weekSplit,
      weekLimitsVnd: buildWeekLimits({
        totalVnd: total,
        weeks,
        roundingVnd: pick(values, "budget.weekly_limit_rounding_vnd", isPosInt),
        weekSplit: "even",
      }),
    };
    const sequence = deps.sequence ?? 1;
    const now = deps.now();
    const sampleAccounts: readonly SampleAccountTemplate[] = Array.isArray(deps.sampleAccounts)
      ? deps.sampleAccounts
      : deps.sampleAccounts
        ? (["spending", "savings", "penalty_savings"] as const).map((kind) => ({
            kind,
            code: ACCOUNT_CODES[kind],
            name: t(`budget.sample.account.${kind}`, deps.locale),
            accountNumber: sampleBankDetails(kind).accountNumber,
          }))
        : [];
    const accounts: BankAccount[] = sampleAccounts.map((a) => ({
      id: deps.newId(),
      name: a.name,
      code: a.code,
      kind: a.kind,
      ...sampleBankDetails(a.kind),
      accountNumber: a.accountNumber,
      ...(a.mailSender === undefined ? {} : { mailSender: a.mailSender }),
      ...(a.mailSubjectKeyword === undefined ? {} : { mailSubjectKeyword: a.mailSubjectKeyword }),
      emailNotificationsConfirmed: false,
    }));
    const cycle: BudgetCycle = {
      id: deps.newId(),
      sequence,
      weeks,
      firstDay: localDate(now, timeZoneFrom(values)),
      state: "draft",
      openedAt: null,
      closedAt: null,
      commitmentId: null,
    };
    return {
      userId,
      fixedCostsNote: fixedCostsNoteFrom(values),
      cycle,
      plan,
      accounts,
      categories: placeDraftCategories(
        draft.categories.map((c) => {
          // A category that names its account is placed there and is not re-placed by kind.
          const own = c.accountCode ? accounts.find((a) => a.code === c.accountCode) : undefined;
          return {
            id: deps.newId(),
            key: c.key,
            name: t(`budget.sample.category.${c.key}`, deps.locale),
            shortCode: c.shortCode,
            priority: c.priority,
            kind: c.kind,
            countsTowardSurplus: c.countsTowardSurplus,
            bankAccountId: own?.id ?? UNASSIGNED_ACCOUNT_ID,
            ...(own ? {} : { draftAccountKind: c.accountKind }),
            cycleLimitVnd: c.cycleLimitVnd,
            wantOrder: c.wantOrder,
          };
        }),
        accounts,
      ),
      audit: [
        {
          at: now.toISOString(),
          userId,
          action: "sample_budget_generated",
          detail: { totalVnd: total, sequence },
        },
      ],
      penaltySavingsUnlock: defaultPenaltySavingsUnlock({
        firstDay: cycle.firstDay,
        cycleWeeks: weeks,
        trialWeeks: pick(values, "trial.weeks", isPosInt),
      }),
      announced: false,
      signedContracts: [],
      fundsAnnounced: false,
      fundings: [],
      openedAnnounced: false,
      closedWeeks: [],
      overspends: [],
      limitAdjustments: [],
      penaltyDebts: [],
      exceptionClaims: [],
      anomalies: [],
      plannedItems: [],
      publishedPlanWeeks: [],
      cycleCloses: [],
      debts: [],
      transactions: [],
      incomePool: [],
      pendingLegs: [],
    };
  }
}

/** The user's time zone setting, or the registry default when missing or invalid. */
export function timeZoneFrom(settings: Partial<Record<SettingKey, unknown>>): string {
  const v = settings["calendar.time_zone"];
  if (typeof v === "string" && v) {
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: v });
      return v;
    } catch {
      // not an IANA zone
    }
  }
  return SETTINGS["calendar.time_zone"].default;
}

/** One formatter per zone: building one costs far more than using it. */
const dateFormats = new Map<string, Intl.DateTimeFormat>();

/** ISO date (YYYY-MM-DD) of `at` in the given IANA time zone. */
export function localDate(at: Date, timeZone: string): string {
  let format = dateFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    // An unknown zone throws above, so only real zones are kept.
    dateFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
