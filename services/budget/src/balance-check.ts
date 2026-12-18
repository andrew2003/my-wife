import { randomUUID } from "node:crypto";
import {
  SETTINGS,
  type AnomalyView,
  type BudgetCategory,
  type EventEnvelope,
  type Locale,
  type SettingKey,
} from "@my-wife/contracts";
import { BANK_FEES_SHORT_CODE } from "./bank-events";
import { bankFeesCategory } from "./bank-event-wiring";
import { isDebtWriteOffRef } from "./debts";
import { unbookedHeldReceipts } from "./held-receipts";
import { isUnbookedPurchase } from "./reversals";
import type { FundingRecord, SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import type { TransactionRecord } from "./transactions";
import { offeredCategories, txnRecordedEvent } from "./unknown-spend";

/** A balance of one account at one moment (contracts: BalanceSnapshotSchema). */
export interface BalanceSnapshot {
  bankAccountId: string;
  balanceVnd: number;
  source: "user" | "email";
  takenAt: string;
}
type Settings = Partial<Record<SettingKey, unknown>>;

/** Allowed gap in whole VND between the ledger and the account balance (spec 10 section 9). */
export function balanceToleranceVnd(settings: Settings): number {
  const raw = settings["budget.balance_tolerance_vnd"];
  return Number.isSafeInteger(raw) && (raw as number) >= 0
    ? (raw as number)
    : SETTINGS["budget.balance_tolerance_vnd"].default;
}

export interface BalanceEvaluation {
  expectedVnd: number;
  /** actual minus expected: negative means money left that the ledger does not explain. */
  differenceVnd: number;
  exceeds: boolean;
}

export interface EvaluateBalanceInput {
  bankAccountId: string;
  previous: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">;
  actual: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">;
  transactions: readonly (Pick<
    TransactionRecord,
    "direction" | "amountVnd" | "occurredAt" | "bankAccountId"
  > & { bankTransactionRef?: string })[];
  /** Funding receipts are not booked as transactions, so they are passed separately. */
  fundings?: readonly Pick<
    FundingRecord,
    | "bankAccountId"
    | "bankTransactionRef"
    | "amountVnd"
    | "occurredAt"
    | "sourceLegRef"
    | "sourceLeg"
  >[];
  toleranceVnd: number;
}

type Movement = EvaluateBalanceInput["transactions"][number];

/**
 * The money funding receipts moved: into the funded account and, once the sending leg is known,
 * out of its source account. A side already booked as a transaction is left out.
 */
function fundingMovements(input: EvaluateBalanceInput): Movement[] {
  const sides = (input.fundings ?? []).flatMap((f): Movement[] => {
    const incoming: Movement = { ...f, direction: "in" };
    if (!f.sourceLeg || !f.sourceLegRef) return [incoming];
    const outgoing: Movement = {
      ...f.sourceLeg,
      bankTransactionRef: f.sourceLegRef,
      amountVnd: f.amountVnd,
      direction: "out",
    };
    return [incoming, outgoing];
  });
  return sides.filter(
    (m) =>
      !input.transactions.some(
        (t) =>
          t.bankTransactionRef === m.bankTransactionRef &&
          t.bankAccountId === m.bankAccountId &&
          t.direction === m.direction,
      ),
  );
}

/**
 * The money of held receipts that left an account and that the ledger shows nowhere else
 * (MW-415). The bank mail explains the gap, so nothing is booked and nothing is missing. Only
 * confirmed facts count: an undecided or rejected model read, a receipt kept without facts or
 * one naming no declared account explains nothing.
 */
function heldOutflows(record: SampleBudgetRecord): Movement[] {
  return unbookedHeldReceipts(record).flatMap(({ facts, confirmed }): Movement[] => {
    if (!confirmed || !facts || facts.direction !== "out" || facts.amountVnd <= 0) return [];
    const hint = facts.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
    return account ? [{ ...facts, bankAccountId: account.id }] : [];
  });
}

type UnknownOutflow = Movement & {
  receiptId: string;
  /** True when the facts came in `receipt.parsed`; an unknown read may still be rejected. */
  confirmed: boolean;
};

/**
 * The money of purchases that have a question and no booking: unknown purchases (MW-449) and late
 * card payments or cash withdrawals (MW-446). Their bank mail explains the gap. Once booked one is
 * a transaction, and a reference shown as a funding's sending leg is counted there, so both are
 * left out. One naming no declared account explains nothing.
 */
function unknownOutflows(record: SampleBudgetRecord): UnknownOutflow[] {
  return record.anomalies.flatMap((a): UnknownOutflow[] => {
    const { receipt, receiptId, bookAs } = a;
    if (!isUnbookedPurchase(a)) return [];
    const hint = receipt.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((x) => x.code.toUpperCase() === hint);
    if (!account) return [];
    const ref = receipt.bankTransactionRef;
    const shown =
      record.transactions.some((t) => t.bankTransactionRef === ref) ||
      record.fundings.some(
        (f) => f.sourceLegRef === ref && f.sourceLeg?.bankAccountId === account.id,
      );
    if (shown) return [];
    return [{ ...receipt, bankAccountId: account.id, receiptId, confirmed: Boolean(bookAs) }];
  });
}

/** Whether a movement of this account falls after the previous snapshot, up to the new one. */
function isBetween(
  m: Pick<Movement, "bankAccountId" | "occurredAt">,
  bankAccountId: string,
  previousAt: string,
  actualAt: string,
): boolean {
  const at = Date.parse(m.occurredAt);
  return (
    m.bankAccountId === bankAccountId && at > Date.parse(previousAt) && at <= Date.parse(actualAt)
  );
}

/**
 * Pure: `expected = previous snapshot + inflows - outflows` of the account for transactions
 * and funding receipts after the previous snapshot up to and including the new one (spec 10
 * section 9). The gap exceeds the tolerance only when strictly larger.
 */
export function evaluateBalance(input: EvaluateBalanceInput): BalanceEvaluation {
  let expectedVnd = input.previous.balanceVnd;
  for (const t of [...input.transactions, ...fundingMovements(input)]) {
    if (!isBetween(t, input.bankAccountId, input.previous.takenAt, input.actual.takenAt)) continue;
    // A debt write-off is booked as an expense but no money left the account.
    if (isDebtWriteOffRef(t.bankTransactionRef)) continue;
    expectedVnd += t.direction === "in" ? t.amountVnd : -t.amountVnd;
  }
  const differenceVnd = input.actual.balanceVnd - expectedVnd;
  return { expectedVnd, differenceVnd, exceeds: Math.abs(differenceVnd) > input.toleranceVnd };
}

export interface BalanceSnapshotStore {
  /** The newest snapshot of the account, if any. */
  latest(userId: string, bankAccountId: string): Promise<BalanceSnapshot | undefined>;
  /** The two newest snapshots of the account: the last period that was checked. */
  lastPeriod(
    userId: string,
    bankAccountId: string,
  ): Promise<{ previous: BalanceSnapshot; actual: BalanceSnapshot } | undefined>;
  /** Appends a snapshot (append-only history). */
  add(userId: string, snapshot: BalanceSnapshot): Promise<void>;
}

export class MemoryBalanceSnapshotStore implements BalanceSnapshotStore {
  private readonly rows = new Map<string, BalanceSnapshot[]>();

  async latest(userId: string, bankAccountId: string) {
    const list = this.rows.get(`${userId}:${bankAccountId}`) ?? [];
    return list.reduce<BalanceSnapshot | undefined>(
      (best, s) => (!best || Date.parse(s.takenAt) > Date.parse(best.takenAt) ? s : best),
      undefined,
    );
  }

  async lastPeriod(userId: string, bankAccountId: string) {
    const list = [...(this.rows.get(`${userId}:${bankAccountId}`) ?? [])].sort(
      (a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt),
    );
    const [previous, actual] = list.slice(-2);
    return previous && actual ? { previous, actual } : undefined;
  }

  async add(userId: string, snapshot: BalanceSnapshot) {
    const key = `${userId}:${snapshot.bankAccountId}`;
    this.rows.set(key, [...(this.rows.get(key) ?? []), { ...snapshot }]);
  }
}

/**
 * Pure: the one category offered for a gap of an account (ADR 0109): the variable category of the
 * account with the most spending booked in the cycle, the first one when nothing was spent, else
 * any variable category. The bank fees category is answered on its own and never suggested. Null
 * when the cycle has no variable category.
 */
export function suggestGapCategory(
  record: Pick<SampleBudgetRecord, "categories" | "transactions">,
  bankAccountId: string,
): string | null {
  const candidates = offeredCategories(record.categories).filter(
    (c) => c.shortCode !== BANK_FEES_SHORT_CODE,
  );
  const spent = (id: string) =>
    record.transactions
      .filter((t) => t.direction === "out" && t.categoryId === id)
      .reduce((sum, t) => sum + t.amountVnd, 0);
  const pool = candidates.some((c) => c.bankAccountId === bankAccountId)
    ? candidates.filter((c) => c.bankAccountId === bankAccountId)
    : candidates;
  let best: (typeof pool)[number] | undefined;
  for (const c of pool) if (!best || spent(c.id) > spent(best.id)) best = c;
  return best?.id ?? null;
}

/** An outflow gap of the last checked period that no receipt explains yet (ADR 0109). */
interface OpenGap {
  userId: string;
  id: string;
  bankAccountId: string;
  gapVnd: number;
  takenAt: string;
  periodKey: string;
}

export type AnswerGapTarget = { target: "category"; categoryId: string } | { target: "bank_fee" };

export type AnswerGapResult =
  | { status: "booked"; categoryId: string; transactionId: string; amountVnd: number }
  | { status: "not_found" | "category_not_offered" | "not_running" };

export interface BalanceCheckDeps {
  store: SampleBudgetStore;
  snapshots: BalanceSnapshotStore;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Settings>;
  /** Whether the user rejected an unknown read; throws when it cannot be told. */
  isReceiptRejected?: (userId: string, receiptId: string) => Promise<boolean>;
  newId?: () => string;
  /** The language of the name of the bank fees category when it is created. */
  locale?: Locale;
}

export interface BalanceInput {
  bankAccountId: string;
  balanceVnd: number;
  takenAt: string;
  source?: BalanceSnapshot["source"];
}

/**
 * The weekly balance check (spec 10 section 9). For each submitted balance it compares the
 * ledger with the account and emits `balance.discrepancy_found` when the gap is above
 * `budget.balance_tolerance_vnd`. The first snapshot of an account is only a baseline. A
 * snapshot not newer than the stored one is ignored, so a repeat emits once. A gap of money that
 * left the account also opens a `missing_receipt` anomaly (ADR 0109); the penalty savings rule
 * is a follow-up.
 */
export function createBalanceCheck(deps: BalanceCheckDeps) {
  /** The unknown purchases that count: a rejected read hides no gap; one reference counts once. */
  async function countedUnknownOutflows(userId: string, candidates: UnknownOutflow[]) {
    const counted = new Map<string | undefined, UnknownOutflow>();
    for (const m of candidates) {
      if (counted.has(m.bankTransactionRef)) continue;
      if (!m.confirmed && (await deps.isReceiptRejected?.(userId, m.receiptId))) continue;
      counted.set(m.bankTransactionRef, m);
    }
    return [...counted.values()];
  }

  /** What the check last said about one period of one account (a revision counts each report). */
  const reported = new Map<string, { revision: number; openDiffVnd: number | undefined }>();

  const found = (
    userId: string,
    b: Pick<BalanceInput, "bankAccountId" | "balanceVnd" | "takenAt">,
    result: BalanceEvaluation,
    revision: number,
    now: Date,
  ) =>
    ({
      id: `${discrepancyId(b)}${revision === 0 ? "" : `-rev-${revision}`}`,
      type: "balance.discrepancy_found",
      occurredAt: now.toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        bankAccountId: b.bankAccountId,
        expectedVnd: result.expectedVnd,
        actualVnd: b.balanceVnd,
        differenceVnd: result.differenceVnd,
      },
    }) as EventEnvelope;

  /** The period's evaluation against the ledger as it is now; `unknown` was counted earlier. */
  function evaluatePeriod(
    record: SampleBudgetRecord,
    toleranceVnd: number,
    bankAccountId: string,
    previous: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">,
    actual: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">,
    unknown: readonly UnknownOutflow[],
  ) {
    // An answer or the deadline may have booked one during the awaits: it is a transaction now.
    const unbooked = new Set(unknownOutflows(record).map((m) => m.receiptId));
    return evaluateBalance({
      bankAccountId,
      previous,
      actual,
      transactions: [
        ...record.transactions,
        ...heldOutflows(record),
        ...unknown.filter((m) => unbooked.has(m.receiptId)),
      ],
      fundings: record.fundings,
      toleranceVnd,
    });
  }

  const unknownOf = async (
    userId: string,
    record: SampleBudgetRecord,
    bankAccountId: string,
    previous: Pick<BalanceSnapshot, "takenAt">,
    actual: Pick<BalanceSnapshot, "takenAt">,
  ) =>
    countedUnknownOutflows(
      userId,
      unknownOutflows(record).filter((m) =>
        isBetween(m, bankAccountId, previous.takenAt, actual.takenAt),
      ),
    );

  const gaps = new Map<string, OpenGap>();

  /**
   * Keeps the open gap in step with the evaluation of a period: only money that left the account
   * and no receipt explains is a missing receipt; money that came in is not.
   */
  function syncGap(
    userId: string,
    b: Pick<BalanceInput, "bankAccountId" | "takenAt">,
    result: BalanceEvaluation,
  ) {
    const id = discrepancyId(b);
    if (!result.exceeds || result.differenceVnd >= 0) {
      gaps.delete(id);
      return;
    }
    const gap: OpenGap = gaps.get(id) ?? {
      userId,
      id,
      bankAccountId: b.bankAccountId,
      gapVnd: 0,
      takenAt: b.takenAt,
      periodKey: periodKey(userId, b),
    };
    gap.gapVnd = -result.differenceVnd;
    gaps.set(id, gap);
  }

  /** The `missing_receipt` rows of the overview. */
  function gapAnomalies(
    userId: string,
    record: Pick<SampleBudgetRecord, "categories" | "transactions">,
  ): AnomalyView[] {
    return [...gaps.values()]
      .filter((g) => g.userId === userId)
      .map((g) => ({
        id: g.id,
        kind: "missing_receipt" as const,
        subjectRef: `account:${g.bankAccountId}`,
        missingReceipt: {
          bankAccountId: g.bankAccountId,
          gapVnd: g.gapVnd,
          takenAt: g.takenAt,
          suggestedCategoryId: suggestGapCategory(record, g.bankAccountId),
        },
      }));
  }

  /**
   * The user's answer to a gap: the ledger entry is built here from the gap held, never from the
   * request, booked to the category or to the bank fees category, and the anomaly closes. The
   * synthetic reference keeps the entry in the next balance check, so the gap is then explained.
   */
  async function answerGap(
    userId: string,
    anomalyId: string,
    answer: AnswerGapTarget,
    now: Date,
  ): Promise<AnswerGapResult> {
    const gap = gaps.get(anomalyId);
    const record = await deps.store.find(userId);
    if (!gap || gap.userId !== userId || !record) return { status: "not_found" };
    if (record.cycle.state !== "running") return { status: "not_running" };
    const account = record.accounts.find((a) => a.id === gap.bankAccountId);
    if (!account) return { status: "not_found" };
    let target: { id: string; create?: BudgetCategory };
    if (answer.target === "bank_fee") {
      target = bankFeesCategory(
        record,
        record.categories,
        account,
        `bank-fees-${userId}`,
        deps.locale ?? "en",
      );
    } else {
      const chosen = offeredCategories(record.categories).find((c) => c.id === answer.categoryId);
      if (!chosen) return { status: "category_not_offered" };
      target = { id: chosen.id };
    }
    const txn: TransactionRecord = {
      id: (deps.newId ?? randomUUID)(),
      cycleId: record.cycle.id,
      receiptId: `balance-gap-${gap.id}`,
      bankTransactionRef: `balance-gap:${gap.id}:${gap.gapVnd}`,
      bankAccountId: gap.bankAccountId,
      direction: "out",
      amountVnd: gap.gapVnd,
      occurredAt: gap.takenAt,
      memo: "",
      counterparty: null,
      transactionType: answer.target === "bank_fee" ? "bank_fee" : "unknown",
      reconciliationResult: answer.target === "bank_fee" ? "unplanned" : "unknown",
      categoryId: target.id,
      announced: false,
    };
    const result = await deps.store.recordTransaction(
      userId,
      record.cycle.id,
      txn,
      now,
      undefined,
      target.create,
    );
    if (result === "not_running") return { status: "not_running" };
    if (result === "duplicate") return { status: "not_found" };
    gaps.delete(gap.id);
    const state = reported.get(gap.periodKey);
    if (state) reported.set(gap.periodKey, { ...state, openDiffVnd: undefined });
    await deps.publish(txnRecordedEvent(userId, txn));
    await deps.store.markTransactionAnnounced(userId, txn.id);
    await deps.publish({
      id: `${gap.id}-resolved-booked`,
      type: "anomaly.resolved",
      occurredAt: now.toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        anomalyId: gap.id,
        resolution: answer.target === "bank_fee" ? "bank_fee" : `category:${target.id}`,
      },
    } as EventEnvelope);
    return {
      status: "booked",
      categoryId: target.id,
      transactionId: txn.id,
      amountVnd: txn.amountVnd,
    };
  }

  async function run(userId: string, balances: readonly BalanceInput[], now: Date) {
    const record = await deps.store.find(userId);
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const toleranceVnd = balanceToleranceVnd(settings);
    let discrepancies = 0;
    for (const b of balances) {
      if (!record?.accounts.some((a) => a.id === b.bankAccountId)) continue;
      if (!Number.isSafeInteger(b.balanceVnd) || Number.isNaN(Date.parse(b.takenAt))) continue;
      const previous = await deps.snapshots.latest(userId, b.bankAccountId);
      if (previous && Date.parse(b.takenAt) <= Date.parse(previous.takenAt)) continue;
      // Asked before the snapshot is stored: when it throws, the same balance can be sent again.
      const unknown = previous ? await unknownOf(userId, record, b.bankAccountId, previous, b) : [];
      await deps.snapshots.add(userId, {
        bankAccountId: b.bankAccountId,
        balanceVnd: b.balanceVnd,
        source: b.source ?? "user",
        takenAt: b.takenAt,
      });
      if (!previous) continue;
      const result = evaluatePeriod(record, toleranceVnd, b.bankAccountId, previous, b, unknown);
      syncGap(userId, b, result);
      if (!result.exceeds) continue;
      discrepancies += 1;
      await deps.publish(found(userId, b, result, 0, now));
      reported.set(periodKey(userId, b), { revision: 0, openDiffVnd: result.differenceVnd });
    }
    return { checked: balances.length, discrepancies };
  }

  /**
   * Evaluates again the last checked period of each account, after the ledger changed: a funding
   * or sending-leg mail can arrive after the weekly check ran (MW-346). A gap that is now
   * explained is closed with `anomaly.resolved`; a gap that changed, or one the late mail made
   * visible, is reported again with the new difference. Nothing is published when nothing
   * changed, so it is safe to call after every receipt.
   */
  async function recheck(userId: string, now: Date) {
    const record = await deps.store.find(userId);
    if (!record) return { revised: 0, resolved: 0 };
    const toleranceVnd = balanceToleranceVnd((await deps.readSettings?.(userId)) ?? {});
    let revised = 0;
    let resolved = 0;
    for (const account of record.accounts) {
      const period = await deps.snapshots.lastPeriod(userId, account.id);
      if (!period) continue;
      const { previous, actual } = period;
      const key = periodKey(userId, actual);
      const state = reported.get(key);
      const unknown = await unknownOf(userId, record, account.id, previous, actual);
      const result = evaluatePeriod(record, toleranceVnd, account.id, previous, actual, unknown);
      syncGap(userId, { bankAccountId: account.id, takenAt: actual.takenAt }, result);
      if (result.exceeds && result.differenceVnd !== state?.openDiffVnd) {
        const revision = state ? state.revision + 1 : 0;
        await deps.publish(found(userId, actual, result, revision, now));
        reported.set(key, { revision, openDiffVnd: result.differenceVnd });
        revised += 1;
      } else if (!result.exceeds && state?.openDiffVnd !== undefined) {
        await deps.publish({
          id: `${discrepancyId(actual)}-resolved-${state.revision}`,
          type: "anomaly.resolved",
          occurredAt: now.toISOString(),
          userId,
          schemaVersion: 1,
          payload: { anomalyId: discrepancyId(actual), resolution: "ledger_explains_balance" },
        } as EventEnvelope);
        reported.set(key, { revision: state.revision, openDiffVnd: undefined });
        resolved += 1;
      }
    }
    return { revised, resolved };
  }
  return { run, recheck, gapAnomalies, answerGap };
}

const discrepancyId = (b: Pick<BalanceInput, "bankAccountId" | "takenAt">) =>
  `balance-discrepancy-${b.bankAccountId}-${b.takenAt}`;
const periodKey = (userId: string, b: Pick<BalanceInput, "bankAccountId" | "takenAt">) =>
  `${userId}:${discrepancyId(b)}`;
