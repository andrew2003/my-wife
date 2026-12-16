import { describe, expect, it } from "vitest";
import type { CyclePlan } from "../src/cycle-plan";
import type { SampleBudgetRecord } from "../src/onboarding";
import { buildOverview } from "../src/overview";
import type { TransactionRecord } from "../src/transactions";

const ROUNDING = 1_000;
const WEEK_2 = new Date("2026-03-11T10:00:00.000Z");

const category = (id: string, cycleLimitVnd: number, kind = "variable", priority = "need") => ({
  id,
  name: id,
  shortCode: id.toUpperCase(),
  priority,
  kind,
  countsTowardSurplus: true,
  bankAccountId: "acc",
  cycleLimitVnd,
  wantOrder: null,
});

const txn = (over: Partial<TransactionRecord>): TransactionRecord => ({
  id: "t",
  cycleId: "c1",
  receiptId: "r",
  bankTransactionRef: "b",
  bankAccountId: "acc",
  direction: "out",
  amountVnd: 100_000,
  occurredAt: "2026-03-10T05:00:00.000Z",
  memo: "m",
  counterparty: null,
  transactionType: "coded_unplanned",
  reconciliationResult: "unplanned",
  categoryId: "food",
  announced: true,
  ...over,
});

const EVEN: CyclePlan = {
  totalVnd: 10_000_000,
  weekSplit: "even",
  weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
};

function record(over: Partial<SampleBudgetRecord> = {}): SampleBudgetRecord {
  return {
    cycle: { id: "c1", firstDay: "2026-03-02", weeks: 4, state: "running", sequence: 1 },
    accounts: [],
    categories: [
      category("food", 4_000_000),
      category("rent", 4_000_000, "fixed"),
      category("save", 2_000_000, "variable", "fund"),
    ],
    plan: EVEN,
    transactions: [],
    anomalies: [],
    limitAdjustments: [],
    ...over,
  } as unknown as SampleBudgetRecord;
}

const totals = (r: SampleBudgetRecord, at = WEEK_2) => {
  const { cycleTotalVnd, weekLimitVnd, weekSpentVnd } = buildOverview(r, at, ROUNDING);
  return { cycleTotalVnd, weekLimitVnd, weekSpentVnd };
};

describe("overview cycle and week totals", () => {
  it.each<[string, Partial<SampleBudgetRecord>, number, number]>([
    ["even split", {}, 10_000_000, 2_500_000],
    [
      "manual split uses the current week's limit",
      {
        plan: {
          totalVnd: 10_000_000,
          weekSplit: "manual",
          weekLimitsVnd: [1_000_000, 4_000_000, 3_000_000, 2_000_000],
        },
      },
      10_000_000,
      4_000_000,
    ],
    [
      "overspend deductions of this week reduce the limit, other weeks do not",
      {
        limitAdjustments: [
          { categoryId: "food", weekIndex: 2, deductionVnd: 300_000 },
          { categoryId: "food", weekIndex: 3, deductionVnd: 900_000 },
        ],
      },
      10_000_000,
      2_200_000,
    ],
    [
      "a deduction cannot take more than the category's weekly limit",
      { limitAdjustments: [{ categoryId: "food", weekIndex: 2, deductionVnd: 9_000_000 }] },
      10_000_000,
      1_500_000,
    ],
    [
      "without a stored plan the category amounts are split evenly",
      { plan: undefined },
      10_000_000,
      2_500_000,
    ],
  ])("%s", (_name, over, cycleTotalVnd, weekLimitVnd) => {
    expect(totals(record(over))).toEqual({ cycleTotalVnd, weekLimitVnd, weekSpentVnd: 0 });
  });

  it.each<[string, Partial<TransactionRecord>[], number]>([
    [
      "all categories of the cycle count",
      [{}, { id: "u", categoryId: "rent", amountVnd: 50_000 }],
      150_000,
    ],
    [
      "other weeks and other cycles do not count",
      [
        { occurredAt: "2026-03-08T23:59:59.999Z" },
        { occurredAt: "2026-03-16T00:00:00.000Z" },
        { cycleId: "c0" },
      ],
      0,
    ],
    [
      "money in, internal transfers and uncategorised spending do not count",
      [
        { direction: "in", transactionType: "income" },
        { categoryId: null, transactionType: "internal_transfer" },
        { categoryId: null, transactionType: "unknown" },
      ],
      0,
    ],
    [
      "a refund restores the spending",
      [
        { id: "o" },
        {
          id: "f",
          direction: "in",
          transactionType: "refund",
          refundOfTransactionId: "o",
          restoredVnd: 40_000,
        },
      ],
      60_000,
    ],
  ])("week spent: %s", (_name, list, expected) => {
    expect(totals(record({ transactions: list.map(txn) })).weekSpentVnd).toBe(expected);
  });

  it("counts later instants in the last week, like the category rows", () => {
    const r = record({ transactions: [txn({ occurredAt: "2026-04-02T00:00:00.000Z" })] });
    expect(totals(r, new Date("2026-04-02T01:00:00.000Z")).weekSpentVnd).toBe(100_000);
  });
});
