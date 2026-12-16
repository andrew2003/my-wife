import { toPublicAccount } from "./bank-accounts";
import {
  SETTINGS,
  type BudgetOverviewResponse,
  type SettingKey,
  type TransactionType,
} from "@my-wife/contracts";
import { localDate, type SampleBudgetRecord } from "./onboarding";
import { effectiveWeeklyLimit, netSpentVnd, netSpentWhere } from "./overspend";
import { answerableCategories, unbookedUnknownExpenses } from "./unknown-spend";
import { buildWeekLimits, weeklyLimitsForRecord } from "./cycle-plan";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

type OverviewData = Extract<BudgetOverviewResponse, { ok: true }>["data"];

/** Pure: 1-based week of `at` inside the cycle, clamped to `1..weeks` (UTC days, as schedule). */
export function currentWeekIndex(firstDay: string, weeks: number, at: Date): number {
  const days = Math.floor((at.getTime() - dayStart(firstDay)) / DAY_MS);
  const index = Math.floor(days / WEEK_DAYS) + 1;
  return Math.min(Math.max(index, 1), weeks);
}

/** Pure: weekIndex of a transaction instant, same rule as `currentWeekIndex`. */
function weekOf(record: SampleBudgetRecord, occurredAt: string): number {
  return currentWeekIndex(record.cycle.firstDay, record.cycle.weeks, new Date(occurredAt));
}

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

/** Confirmed funding receipts as ledger rows (ADR 0063); they never touch a category. */
function fundingTransactions(record: SampleBudgetRecord) {
  return record.fundings.map((f) => ({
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
 * foreign card payments, which have no category yet (ADR 0061). Weeks are UTC days; "today" is the
 * day of `now` in `timeZone`. The money-in totals cover the current cycle only, like the spent
 * ones, and group a week as the row's `weekIndex` does (ADR 0063).
 */
export function buildOverview(
  record: SampleBudgetRecord,
  now: Date,
  roundingVnd: number,
  timeZone: string = SETTINGS["calendar.time_zone"].default,
): OverviewData {
  const { cycle } = record;
  const weekIndex = currentWeekIndex(cycle.firstDay, cycle.weeks, now);
  const start = dayStart(cycle.firstDay) + (weekIndex - 1) * WEEK_DAYS * DAY_MS;
  // The last week also takes any instant after the cycle's nominal end.
  const end = weekIndex === cycle.weeks ? Infinity : start + WEEK_DAYS * DAY_MS;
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
    const spentVnd = netSpentVnd(record, category.id, start, end);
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
  const uncategorized = [
    ...unbookedUnknownExpenses(record).map((a) => a.receipt),
    ...unassignedForeignCardSpend(record),
  ];
  for (const { amountVnd, occurredAt } of uncategorized) {
    const at = Date.parse(occurredAt);
    cycleSpentVnd += amountVnd;
    if (at >= start && at < end) weekSpentVnd += amountVnd;
    if (isToday(occurredAt)) todaySpentVnd += amountVnd;
  }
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
    weekInVnd: sumVnd(moneyIn.filter((t) => weekOf(record, t.occurredAt) === weekIndex)),
    cycleInVnd: sumVnd(moneyIn),
    bankAccounts: record.accounts.map(toPublicAccount),
    categories,
    transactions: ledger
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
        weekIndex: weekOf(record, t.occurredAt),
        linkedTransactionId: null,
        adjustmentOf: null,
        ...("fundingCode" in t ? { fundingCode: t.fundingCode } : {}),
      })),
    anomalies: record.anomalies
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
  };
}

/** The user's rounding setting, or the registry default when missing or invalid. */
export function roundingFrom(settings: Partial<Record<SettingKey, unknown>>): number {
  const v = settings["budget.weekly_limit_rounding_vnd"];
  return Number.isSafeInteger(v) && (v as number) > 0
    ? (v as number)
    : SETTINGS["budget.weekly_limit_rounding_vnd"].default;
}
