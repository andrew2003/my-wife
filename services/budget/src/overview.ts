import { toPublicAccount } from "./bank-accounts";
import {
  SETTINGS,
  type BudgetOverviewResponse,
  type SettingKey,
  type TransactionType,
} from "@my-wife/contracts";
import { weekIndexIn, weekNumberIn } from "./cycle-week";
import { localDate, type SampleBudgetRecord } from "./onboarding";
import { effectiveWeeklyLimit, netSpentWhere } from "./overspend";
import { unbookedHeldReceipts } from "./held-receipts";
import { answerableCategories, unbookedUnknownExpenses } from "./unknown-spend";
import { buildWeekLimits, weeklyLimitsForRecord } from "./cycle-plan";

type OverviewData = Extract<BudgetOverviewResponse, { ok: true }>["data"];

/**
 * Pure: the outgoing foreign card payments of the current cycle that have no category yet. No
 * category row holds them, so the totals add them separately; once assigned they leave this list.
 */
function unassignedForeignCardSpend(record: SampleBudgetRecord) {
  return record.transactions.filter(
    (t) =>
      t.cycleId === record.cycle.id &&
      t.transactionType === "foreign_card" &&
      t.direction === "out" &&
      t.categoryId === null,
  );
}

/**
 * Pure: the net of the unassigned foreign card payments in a window, never below zero. A
 * reversal is netted in the window it was booked in, like a refund of a categorised payment.
 */
function netForeignCardVnd(
  record: SampleBudgetRecord,
  isInWindow: (occurredAt: string) => boolean,
): number {
  const originals = unassignedForeignCardSpend(record);
  const ids = new Set(originals.map((t) => t.id));
  const outVnd = originals
    .filter((t) => isInWindow(t.occurredAt))
    .reduce((sum, t) => sum + t.amountVnd, 0);
  const restoredVnd = record.transactions
    .filter((t) => t.refundOfTransactionId && ids.has(t.refundOfTransactionId))
    .filter((t) => t.cycleId === record.cycle.id && isInWindow(t.occurredAt))
    .reduce((sum, t) => sum + (t.restoredVnd ?? 0), 0);
  return Math.max(0, outVnd - restoredVnd);
}

/**
 * Pure: the open unknown expenses not booked yet, over a window, less what already came back,
 * netted in the window the money returned in.
 */
function netUnbookedVnd(
  record: SampleBudgetRecord,
  isSpentInWindow: (occurredAt: string) => boolean,
  isBackInWindow: (occurredAt: string) => boolean,
): number {
  const expenses = unbookedUnknownExpenses(record);
  const refs = new Set(expenses.map((a) => a.receipt.bankTransactionRef));
  const outVnd = expenses
    .filter((a) => isSpentInWindow(a.receipt.occurredAt))
    .reduce((sum, a) => sum + a.receipt.amountVnd, 0);
  const restoredVnd = record.transactions
    .filter((t) => t.reversalOfRef && refs.has(t.reversalOfRef))
    .filter((t) => t.cycleId === record.cycle.id && isBackInWindow(t.occurredAt))
    .reduce((sum, t) => sum + (t.restoredVnd ?? 0), 0);
  return Math.max(0, outVnd - restoredVnd);
}

/** Confirmed funding receipts as ledger rows (ADR 0063); they never touch a category. */
function fundingTransactions(record: SampleBudgetRecord) {
  // Money held for the signed next cycle belongs to it, not to the running one (Q-CB).
  const held = record.nextDraft?.cycle.id;
  return record.fundings
    .filter((f) => f.cycleId !== held)
    .map((f) => ({
      id: `funding-${f.receiptId}`,
      receiptId: f.receiptId,
      bankAccountId: f.bankAccountId,
      direction: "in" as const,
      amountVnd: f.amountVnd,
      occurredAt: f.occurredAt,
      memo: f.memo,
      counterparty: f.counterparty,
      transactionType: "cycle_funding" as const,
      reconciliationResult: "matched" as const,
      categoryId: null,
      cycleId: f.cycleId,
      fundingCode: f.fundingCode,
    }));
}

/**
 * Pure: how much of a ledger row is money in. Of a refund only the income part counts, as the
 * restored part already lowers what was spent; an internal transfer only moves the user's own
 * money between accounts.
 */
function moneyInVnd(t: {
  direction: "in" | "out";
  transactionType: TransactionType;
  amountVnd: number;
  restoredVnd?: number;
}): number {
  if (t.direction !== "in" || t.transactionType === "internal_transfer") return 0;
  return t.transactionType === "refund" ? t.amountVnd - (t.restoredVnd ?? 0) : t.amountVnd;
}

/**
 * Pure: the overview of the user's cycle at `now` (ADR 0012). Limits follow the weekly plan
 * with deductions from earlier overspends; `roundingVnd` and `timeZone` are the user's settings.
 * The cycle, week and today totals also hold the open unknown expenses and the unassigned
 * foreign card payments, which have no category yet (ADR 0061). Weeks and "today" are local dates
 * in `timeZone`. The money-in totals cover the current cycle only, like the spent ones, and group
 * a week as the row's `weekIndex` does (ADR 0063). A booked row after the nominal end of the cycle
 * belongs to the last week; an open unknown expense dated there belongs to no week, as the row
 * list places it by its date.
 */
export function buildOverview(
  record: SampleBudgetRecord,
  now: Date,
  roundingVnd: number,
  timeZone: string = SETTINGS["calendar.time_zone"].default,
): OverviewData {
  const { cycle } = record;
  const weekIndex = weekIndexIn(record, now, timeZone);
  const weekNumber = (occurredAt: string) => weekNumberIn(record, new Date(occurredAt), timeZone);
  const weekOf = (occurredAt: string) => weekIndexIn(record, new Date(occurredAt), timeZone);
  // A booked row of this week; the last week also takes any row after the cycle's nominal end.
  const isThisWeek = (occurredAt: string) => {
    const week = weekNumber(occurredAt);
    return weekIndex === cycle.weeks ? week >= weekIndex : week === weekIndex;
  };
  const today = localDate(now, timeZone);
  const isToday = (occurredAt: string) => localDate(new Date(occurredAt), timeZone) === today;
  let deductedVnd = 0;
  let todaySpentVnd = 0;
  const categories = record.categories.map((category) => {
    const base = weeklyLimitsForRecord(record, category.cycleLimitVnd, roundingVnd)[weekIndex - 1]!;
    const weeklyLimitVnd = effectiveWeeklyLimit(
      base,
      category.id,
      weekIndex,
      record.limitAdjustments,
    );
    deductedVnd += base - weeklyLimitVnd;
    const spentVnd = netSpentWhere(record, category.id, isThisWeek);
    const cycleSpentVnd = netSpentWhere(record, category.id, () => true);
    todaySpentVnd += netSpentWhere(record, category.id, isToday);
    return {
      category,
      weeklyLimitVnd,
      spentVnd,
      remainingVnd: weeklyLimitVnd - spentVnd,
      cycleSpentVnd,
      cycleRemainingVnd: category.cycleLimitVnd - cycleSpentVnd,
    };
  });
  // A record without a stored plan (older data) has the sum of its categories, split evenly.
  const cycleTotalVnd =
    record.plan?.totalVnd ?? record.categories.reduce((sum, c) => sum + c.cycleLimitVnd, 0);
  const plannedWeekVnd = (record.plan?.weekLimitsVnd ??
    buildWeekLimits({
      totalVnd: cycleTotalVnd,
      weeks: cycle.weeks,
      roundingVnd,
      weekSplit: "even",
    }))[weekIndex - 1]!;
  let weekSpentVnd = categories.reduce((sum, c) => sum + c.spentVnd, 0);
  let cycleSpentVnd = categories.reduce((sum, c) => sum + c.cycleSpentVnd, 0);
  const inThisWeek = (occurredAt: string) => weekNumber(occurredAt) === weekIndex;
  cycleSpentVnd += netUnbookedVnd(
    record,
    () => true,
    () => true,
  );
  weekSpentVnd += netUnbookedVnd(record, inThisWeek, isThisWeek);
  todaySpentVnd += netUnbookedVnd(record, isToday, isToday);
  cycleSpentVnd += netForeignCardVnd(record, () => true);
  weekSpentVnd += netForeignCardVnd(record, isThisWeek);
  todaySpentVnd += netForeignCardVnd(record, isToday);
  const pastIds = new Set((record.pastCycles ?? []).map((p) => p.cycle.id));
  const ledger = [...record.transactions, ...fundingTransactions(record)];
  const moneyIn = ledger.filter((t) => t.cycleId === cycle.id);
  const sumVnd = (rows: typeof moneyIn) => rows.reduce((sum, t) => sum + moneyInVnd(t), 0);
  return {
    cycle,
    weekIndex,
    cycleTotalVnd,
    weekLimitVnd: Math.max(0, plannedWeekVnd - deductedVnd),
    weekSpentVnd,
    cycleSpentVnd,
    cycleRemainingVnd: cycleTotalVnd - cycleSpentVnd,
    todaySpentVnd,
    todayInVnd: sumVnd(moneyIn.filter((t) => isToday(t.occurredAt))),
    weekInVnd: sumVnd(moneyIn.filter((t) => weekOf(t.occurredAt) === weekIndex)),
    cycleInVnd: sumVnd(moneyIn),
    bankAccounts: record.accounts.map(toPublicAccount),
    categories,
    // Rows of an earlier cycle that a later one replaced belong to its history, not to this overview.
    transactions: ledger
      .filter((t) => !pastIds.has(t.cycleId))
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map((t) => ({
        id: t.id,
        receiptId: t.receiptId,
        bankAccountId: t.bankAccountId,
        direction: t.direction,
        amountVnd: t.amountVnd,
        occurredAt: t.occurredAt,
        memo: t.memo,
        counterparty: t.counterparty,
        transactionType: t.transactionType,
        reconciliationResult: t.reconciliationResult,
        categoryId: t.categoryId,
        plannedItemId: null,
        cycleId: t.cycleId,
        weekIndex: weekOf(t.occurredAt),
        linkedTransactionId: null,
        adjustmentOf: null,
        ...("fundingCode" in t ? { fundingCode: t.fundingCode } : {}),
      })),
    anomalies: [
      ...record.anomalies
        .filter((a) => a.state === "open")
        .map((a) => ({
          id: a.id,
          kind: a.kind,
          subjectRef: `receipt:${a.receiptId}`,
          expense: {
            amountVnd: a.receipt.amountVnd,
            occurredAt: a.receipt.occurredAt,
            memo: a.receipt.memo,
            offeredCategoryIds: answerableCategories(record, a).map((c) => c.id),
          },
        })),
      // No `expense`: it may be money in, and there is no category to choose.
      ...unbookedHeldReceipts(record).map((h) => ({
        id: `held-${h.receiptId}`,
        kind: h.failed ? ("receipt_failed" as const) : ("unknown_receipt" as const),
        subjectRef: `receipt:${h.receiptId}`,
      })),
    ],
  };
}

/** The user's rounding setting, or the registry default when missing or invalid. */
export function roundingFrom(settings: Partial<Record<SettingKey, unknown>>): number {
  const v = settings["budget.weekly_limit_rounding_vnd"];
  return Number.isSafeInteger(v) && (v as number) > 0
    ? (v as number)
    : SETTINGS["budget.weekly_limit_rounding_vnd"].default;
}
