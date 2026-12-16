import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { MemorySampleBudgetStore, type SampleBudgetRecord } from "../src/onboarding";
import { buildOverview } from "../src/overview";
import type { TransactionRecord } from "../src/transactions";
import {
  createUnknownSpendHandlers,
  type AnomalyRecord,
  type UnknownReceipt,
} from "../src/unknown-spend";

const ROUNDING = 1_000;
const ZONE = "Asia/Ho_Chi_Minh";
/** Wednesday of week 2, 17:00 in the user's zone. */
const NOW = new Date("2026-03-11T10:00:00.000Z");

const category = (id: string, cycleLimitVnd: number, kind = "variable") => ({
  id,
  name: id,
  shortCode: id.toUpperCase(),
  priority: "need",
  kind,
  countsTowardSurplus: true,
  bankAccountId: "acc",
  cycleLimitVnd,
  wantOrder: null,
});

const txn = (over: Partial<TransactionRecord> = {}): TransactionRecord => ({
  id: "t",
  cycleId: "c1",
  receiptId: "r",
  bankTransactionRef: "b",
  bankAccountId: "acc",
  direction: "out",
  amountVnd: 100_000,
  occurredAt: "2026-03-11T05:00:00.000Z",
  memo: "m",
  counterparty: null,
  transactionType: "coded_unplanned",
  reconciliationResult: "unplanned",
  categoryId: "food",
  announced: true,
  ...over,
});

const refund = (over: Partial<TransactionRecord> = {}) =>
  txn({
    id: "f",
    direction: "in",
    transactionType: "refund",
    refundOfTransactionId: "t",
    restoredVnd: 40_000,
    ...over,
  });

const unknown = (
  over: Partial<AnomalyRecord> = {},
  receipt: Partial<UnknownReceipt> = {},
): AnomalyRecord => ({
  id: "a1",
  kind: "unknown_receipt",
  receiptId: "ru",
  cycleId: "c1",
  questionId: "q-a1",
  expiresAt: "2026-03-12T05:00:00.000Z",
  receipt: {
    bankTransactionRef: "bu",
    bankAccountHint: "ACC",
    direction: "out",
    amountVnd: 40_000,
    occurredAt: "2026-03-11T01:02:00.000Z",
    memo: "ck 0802",
    counterparty: null,
    ...receipt,
  },
  state: "open",
  resolvedCategoryId: null,
  transactionId: null,
  openedAnnounced: true,
  resolvedAnnounced: false,
  ...over,
});

function record(over: Partial<SampleBudgetRecord> = {}): SampleBudgetRecord {
  return {
    userId: "u1",
    cycle: {
      id: "c1",
      firstDay: "2026-03-02",
      weeks: 4,
      state: "running",
      sequence: 1,
      openedAt: null,
      closedAt: null,
      commitmentId: null,
    },
    accounts: [],
    categories: [category("food", 4_000_000), category("rent", 6_000_000, "fixed")],
    transactions: [],
    fundings: [],
    anomalies: [],
    limitAdjustments: [],
    audit: [],
    ...over,
  } as unknown as SampleBudgetRecord;
}

const figures = (r: SampleBudgetRecord, at = NOW, zone = ZONE) => {
  const d = buildOverview(r, at, ROUNDING, zone);
  return {
    cycle: d.cycleSpentVnd,
    left: d.cycleRemainingVnd,
    week: d.weekSpentVnd,
    today: d.todaySpentVnd,
  };
};
const spent = (cycle: number, week: number, today: number) => ({
  cycle,
  left: 10_000_000 - cycle,
  week,
  today,
});

describe("overview cycle, week and today totals", () => {
  it.each<[string, Partial<SampleBudgetRecord>, ReturnType<typeof spent>]>([
    ["nothing spent", {}, spent(0, 0, 0)],
    [
      "earlier weeks count in the cycle only, earlier days in the cycle and week",
      {
        transactions: [
          txn({ id: "w1", amountVnd: 1_000, occurredAt: "2026-03-03T05:00:00.000Z" }),
          txn({ id: "mon", amountVnd: 20_000, occurredAt: "2026-03-09T05:00:00.000Z" }),
          txn({ id: "now", amountVnd: 300_000, categoryId: "rent" }),
        ],
      },
      spent(321_000, 320_000, 300_000),
    ],
    [
      "a refund is netted in all three",
      { transactions: [txn(), refund()] },
      spent(60_000, 60_000, 60_000),
    ],
    [
      "a refund today of an earlier day never makes today negative or lowers another category",
      {
        transactions: [
          txn({ occurredAt: "2026-03-09T05:00:00.000Z" }),
          refund(),
          txn({ id: "r", categoryId: "rent", amountVnd: 5_000 }),
        ],
      },
      spent(65_000, 65_000, 5_000),
    ],
    [
      "other cycles, money in and internal transfers do not count",
      {
        transactions: [
          txn({ cycleId: "c0" }),
          txn({ id: "i", direction: "in", transactionType: "income" }),
          txn({ id: "x", categoryId: null, transactionType: "internal_transfer" }),
        ],
      },
      spent(0, 0, 0),
    ],
    [
      "an open unknown expense of today counts in all three",
      { transactions: [txn()], anomalies: [unknown()] },
      spent(140_000, 140_000, 140_000),
    ],
    [
      "an open unknown expense of an earlier week counts in the cycle only",
      { anomalies: [unknown({}, { occurredAt: "2026-03-03T05:00:00.000Z" })] },
      spent(40_000, 0, 0),
    ],
    [
      "an open unknown expense of another cycle does not count",
      { anomalies: [unknown({ cycleId: "c0" })] },
      spent(0, 0, 0),
    ],
    [
      "a resolved unknown expense counts once, as its booked transaction",
      {
        transactions: [txn({ amountVnd: 40_000, bankTransactionRef: "bu" })],
        anomalies: [unknown({ state: "resolved" })],
      },
      spent(40_000, 40_000, 40_000),
    ],
    [
      "an anomaly whose bank reference is already booked is not counted twice",
      {
        transactions: [txn({ amountVnd: 40_000, bankTransactionRef: "bu" })],
        anomalies: [unknown()],
      },
      spent(40_000, 40_000, 40_000),
    ],
    [
      "two open anomalies with the same bank reference count once",
      { anomalies: [unknown(), unknown({ id: "a2", receiptId: "ru2" })] },
      spent(40_000, 40_000, 40_000),
    ],
    [
      "open anomalies with different bank references both count",
      {
        anomalies: [
          unknown(),
          unknown({ id: "a2", receiptId: "ru2" }, { bankTransactionRef: "bu2" }),
        ],
      },
      spent(80_000, 80_000, 80_000),
    ],
    [
      "an earlier cycle's anomaly does not hide a current one with its bank reference",
      { anomalies: [unknown({ id: "a0", cycleId: "c0" }), unknown()] },
      spent(40_000, 40_000, 40_000),
    ],
    [
      "overspending leaves a negative amount",
      { transactions: [txn({ amountVnd: 12_000_000 })] },
      spent(12_000_000, 12_000_000, 12_000_000),
    ],
  ])("%s", (_name, over, expected) => {
    expect(figures(record(over))).toEqual(expected);
  });

  const foreign = (over: Partial<TransactionRecord> = {}) =>
    txn({
      id: "fx",
      bankTransactionRef: "bfx",
      amountVnd: 70_000,
      transactionType: "foreign_card",
      reconciliationResult: "unknown",
      categoryId: null,
      currency: "USD",
      ...over,
    });
  const foodSpent = (r: SampleBudgetRecord) =>
    buildOverview(r, NOW, ROUNDING, ZONE).categories.map((c) => [c.spentVnd, c.cycleSpentVnd]);

  it.each<[string, Partial<TransactionRecord>, ReturnType<typeof spent>, number]>([
    ["unassigned, today: all totals, no category", {}, spent(70_000, 70_000, 70_000), 0],
    [
      "unassigned, earlier this week: cycle and week",
      { occurredAt: "2026-03-09T05:00:00.000Z" },
      spent(70_000, 70_000, 0),
      0,
    ],
    [
      "unassigned, earlier week: cycle only",
      { occurredAt: "2026-03-03T05:00:00.000Z" },
      spent(70_000, 0, 0),
      0,
    ],
    ["unassigned, another cycle: nowhere", { cycleId: "c0" }, spent(0, 0, 0), 0],
    ["unassigned money in: nowhere", { direction: "in" }, spent(0, 0, 0), 0],
    [
      "assigned: once, in its category",
      { categoryId: "food" },
      spent(70_000, 70_000, 70_000),
      70_000,
    ],
  ])("foreign card %s", (_name, over, totals, inFood) => {
    const r = record({ transactions: [foreign(over)] });
    expect(figures(r)).toEqual(totals);
    expect(foodSpent(r)[0]![1]).toBe(inFood);
    expect(foodSpent(r)[1]).toEqual([0, 0]);
  });

  it("counts an unassigned foreign card once beside an open unknown expense of its reference", () => {
    const r = record({
      transactions: [foreign({ bankTransactionRef: "bu" })],
      anomalies: [unknown()],
    });
    expect(figures(r)).toEqual(spent(70_000, 70_000, 70_000));
  });

  it.each<[string, string, string, number]>([
    ["local midnight starts the day", "2026-03-10T17:00:00.000Z", ZONE, 100_000],
    ["one millisecond earlier is yesterday", "2026-03-10T16:59:59.999Z", ZONE, 0],
    ["the last local millisecond is today", "2026-03-11T16:59:59.999Z", ZONE, 100_000],
    ["the next local day is not today", "2026-03-11T17:00:00.000Z", ZONE, 0],
    ["another zone has another day", "2026-03-10T17:00:00.000Z", "UTC", 0],
  ])("today: %s", (_name, occurredAt, zone, expected) => {
    const r = record({
      transactions: [txn({ occurredAt })],
      anomalies: [unknown({}, { occurredAt })],
    });
    expect(figures(r, NOW, zone).today).toBe(expected === 0 ? 0 : 140_000);
  });

  it("returns spent and left of the cycle for each category", () => {
    const data = buildOverview(
      record({
        transactions: [
          txn({ amountVnd: 270_000, occurredAt: "2026-03-03T05:00:00.000Z" }),
          refund({ occurredAt: "2026-03-10T05:00:00.000Z" }),
        ],
        anomalies: [unknown()],
      }),
      NOW,
      ROUNDING,
      ZONE,
    );
    expect(
      data.categories.map((c) => [c.category.id, c.cycleSpentVnd, c.cycleRemainingVnd]),
    ).toEqual([
      ["food", 230_000, 3_770_000],
      ["rent", 0, 6_000_000],
    ]);
    expect(data.cycleSpentVnd).toBe(270_000);
  });
});

describe("overview open unknown expenses", () => {
  it("returns amount, time, memo and the offered categories of open ones only", () => {
    const data = buildOverview(
      record({ anomalies: [unknown(), unknown({ id: "a2", state: "resolved" })] }),
      NOW,
      ROUNDING,
      ZONE,
    );
    expect(data.anomalies).toEqual([
      {
        id: "a1",
        kind: "unknown_receipt",
        subjectRef: "receipt:ru",
        expense: {
          amountVnd: 40_000,
          occurredAt: "2026-03-11T01:02:00.000Z",
          memo: "ck 0802",
          offeredCategoryIds: ["food"],
        },
      },
    ]);
  });
});

describe("overview offers only the categories a reply accepts", () => {
  const cycle = (state: string) => ({ ...record().cycle, state }) as SampleBudgetRecord["cycle"];

  it.each<[string, Partial<SampleBudgetRecord>, string[]]>([
    ["an anomaly of the running cycle", { anomalies: [unknown()] }, ["food"]],
    ["an anomaly of an earlier cycle", { anomalies: [unknown({ cycleId: "c0" })] }, []],
    ["a cycle that is not running", { cycle: cycle("closed"), anomalies: [unknown()] }, []],
    [
      "a bank reference that is already booked",
      { transactions: [txn({ bankTransactionRef: "bu" })], anomalies: [unknown()] },
      [],
    ],
  ])("%s", async (_name, over, offered) => {
    const store = new MemorySampleBudgetStore();
    await store.insertIfAbsent(record(over));
    const stored = (await store.find("u1"))!;
    const data = buildOverview(stored, NOW, ROUNDING, ZONE);
    expect(data.anomalies[0]?.expense?.offeredCategoryIds).toEqual(offered);

    const { answer } = createUnknownSpendHandlers({
      store,
      now: () => NOW,
      newId: () => "new-txn",
      publish: () => {},
      readReceipt: async () => undefined,
    });
    const result = await answer("u1", "a1", "food");
    expect(result.status === "booked").toBe(offered.includes("food"));
  });
});

describe("GET /budget/overview figures", () => {
  it.each<[string, Record<string, unknown>, number]>([
    ["uses the user's time zone", { "calendar.time_zone": "UTC" }, 0],
    ["falls back to the default zone", {}, 40_000],
    ["ignores an invalid zone", { "calendar.time_zone": "Nowhere/City" }, 40_000],
  ])("%s", async (_name, settings, todaySpentVnd) => {
    const store = new MemorySampleBudgetStore();
    await store.insertIfAbsent(
      record({ anomalies: [unknown({}, { occurredAt: "2026-03-10T17:30:00.000Z" })] }),
    );
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        store,
        now: () => NOW,
        readSettings: async () => settings,
      },
    );
    const res = await app.inject({
      method: "GET",
      url: "/budget/overview",
      headers: { "x-user-id": "u1" },
    });
    const body = BudgetOverviewResponseSchema.parse(res.json());
    expect(body).toMatchObject({ ok: true, data: { todaySpentVnd, cycleSpentVnd: 40_000 } });
  });
});
