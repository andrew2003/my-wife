/**
 * What reversing an answered balance gap does to weeks that already closed: every week the
 * receipt or the reversal touches is recomputed, in the running cycle and in an ended one, so the
 * money is penalised once (MW-673, #1558; spec 12 section 3, no appeal window).
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { MemoryBalanceSnapshotStore } from "../src/balance-check";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";
import { effectiveAllocation, splitSurplus, surplusTotalVnd } from "../src/surplus";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const OPENED = new Date("2026-03-02T00:00:00.000Z");
const NOW = new Date("2026-03-31T01:00:00.000Z");
const FIRST_DAYS = ["2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23"];
const START = 1_000_000;
const BALANCE_0 = "2026-03-02T00:00:00.000Z";
const IN_WEEK1 = "2026-03-04T05:00:00.000Z";
const IN_WEEK2 = "2026-03-10T05:00:00.000Z";
const IN_WEEK4 = "2026-03-24T05:00:00.000Z";

/** A cycle of four weeks; `first` allows 50,000 VND a week, `second` as given. */
async function setup(secondCycleLimitVnd: number) {
  const userId = "u1";
  let n = 0;
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => OPENED,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: OPENED.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get(userId)!;
  Object.assign(record.cycle, {
    state: "running",
    firstDay: FIRST_DAYS[0],
    weeks: 4,
    openedAt: OPENED.toISOString(),
  });
  record.plan = undefined;
  for (const c of record.categories) if (c.priority === "want") c.priority = "need";
  const variable = record.categories.filter((c) => c.kind === "variable");
  const first = variable[0]!;
  const second = variable[1]!;
  first.cycleLimitVnd = 200_000;
  second.cycleLimitVnd = secondCycleLimitVnd;
  const spending = record.accounts.find((a) => a.kind === "spending")!;
  const published: EventEnvelope[] = [];
  const facts = new Map<string, unknown>();
  const app = createApp(config, {
    store,
    balances: new MemoryBalanceSnapshotStore(),
    now: () => NOW,
    publish: (e) => void published.push(e),
    readSettings: async () => ({}),
    readReceipt: async (_user, receiptId) => facts.get(receiptId) as never,
    isReceiptRejected: async () => false,
  });
  await app.ready();
  const headers = { "x-user-id": userId };
  const envelope = (type: string, id: string, payload: object) =>
    ({
      id,
      type,
      occurredAt: NOW.toISOString(),
      userId,
      schemaVersion: 1,
      payload,
    }) as unknown as EventEnvelope;
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers, payload });
  const snapshot = (balanceVnd: number, takenAt: string) =>
    post("/budget/balance-snapshots", { bankAccountId: spending.id, balanceVnd, takenAt });

  return {
    record,
    first,
    second,
    published,
    /** A gap of 75,000 VND found at `takenAt` and answered to `first`. */
    async answeredGap(takenAt: string) {
      await snapshot(START, BALANCE_0);
      await snapshot(START - 75_000, takenAt);
      const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
      const body = BudgetOverviewResponseSchema.parse(res.json());
      if (!body.ok) throw new Error("expected ok");
      const gap = body.data.anomalies.find((a) => a.kind === "missing_receipt")!;
      const answered = await post(`/budget/anomalies/${gap.id}/balance-gap`, {
        target: "category",
        categoryId: first.id,
      });
      expect(answered.statusCode).toBe(200);
    },
    async closeWeeks(upTo: number) {
      const close = createWeekClosedHandler({
        store,
        now: () => NOW,
        publish: () => undefined,
        readSettings: async () => ({}),
      });
      for (let week = 1; week <= upTo; week += 1) {
        const firstDay = FIRST_DAYS[week - 1]!;
        await close(
          envelope("week.closed", `wc-${week}`, {
            weekId: `w-${firstDay}`,
            firstDay,
            weekIndexInCycle: week,
          }),
        );
      }
    },
    receipt: (amountVnd: number, occurredAt: string, shortCode: string) =>
      app.onReceiptParsed(
        envelope("receipt.parsed", "late", {
          receiptId: "late",
          bankTransactionRef: "FT-late",
          bankAccountHint: spending.code,
          direction: "out",
          amountVnd,
          currency: "VND",
          counterparty: null,
          memo: shortCode,
          occurredAt,
          source: "email",
          fxProvisional: false,
        }),
      ),
    /** An unknown receipt, then its category answered on the web. */
    async unknownAnswered(amountVnd: number, occurredAt: string, categoryId: string) {
      facts.set("asked", {
        receiptId: "asked",
        bankTransactionRef: "FT-asked",
        bankAccountHint: spending.code,
        direction: "out",
        amountVnd,
        counterparty: null,
        memo: "",
        occurredAt,
      });
      await app.onReceiptUnknown(
        envelope("receipt.unknown", "asked", { receiptId: "asked", reason: "unknown_template" }),
      );
      const anomaly = record.anomalies[0]!;
      const res = await post(`/budget/anomalies/${anomaly.id}/category`, { categoryId });
      expect(res.statusCode).toBe(200);
    },
    overspends: () =>
      record.overspends
        .map((o) => [o.weekIndex, o.categoryId === first.id ? "first" : "second", o.excessVnd])
        .sort(),
    deductions: () =>
      record.limitAdjustments
        .map((a) => [a.weekIndex, a.categoryId === first.id ? "first" : "second", a.deductionVnd])
        .sort(),
    debtVnd: () => record.penaltyDebts.reduce((sum, d) => sum + d.amountVnd, 0),
    detected: () => published.filter((e) => e.type === "overspend.detected"),
  };
}

const ROOMY = 8_000_000;

interface Case {
  name: string;
  ended: boolean;
  to: "first" | "second";
  secondLimitVnd: number;
  overspends: unknown[];
  deductions: unknown[];
}

/** The gap is found in week 2 and the receipt behind it is dated week 1. */
const CASES: Case[] = [
  {
    name: "moves the excess to the receipt's week in the running cycle",
    ended: false,
    to: "first",
    secondLimitVnd: ROOMY,
    overspends: [[1, "first", 25_000]],
    deductions: [[2, "first", 25_000]],
  },
  {
    name: "removes the excess when the receipt's category has room",
    ended: false,
    to: "second",
    secondLimitVnd: ROOMY,
    overspends: [],
    deductions: [],
  },
  {
    name: "raises the excess of the receipt's category in its own week",
    ended: false,
    to: "second",
    secondLimitVnd: 200_000,
    overspends: [[1, "second", 25_000]],
    deductions: [[2, "second", 25_000]],
  },
  {
    name: "penalises the same category once in an ended cycle",
    ended: true,
    to: "first",
    secondLimitVnd: ROOMY,
    overspends: [[1, "first", 25_000]],
    deductions: [[2, "first", 25_000]],
  },
  {
    name: "removes the answered excess of an ended cycle for another category",
    ended: true,
    to: "second",
    secondLimitVnd: ROOMY,
    overspends: [],
    deductions: [],
  },
  {
    name: "moves the excess between categories of an ended cycle",
    ended: true,
    to: "second",
    secondLimitVnd: 200_000,
    overspends: [[1, "second", 25_000]],
    deductions: [[2, "second", 25_000]],
  },
];

describe("closed weeks after a reversed gap answer", () => {
  it.each(CASES)("$name", async ({ ended, to, secondLimitVnd, overspends, deductions }) => {
    const s = await setup(secondLimitVnd);
    await s.answeredGap(IN_WEEK2);
    await s.closeWeeks(2);
    expect(s.overspends()).toEqual([[2, "first", 25_000]]);
    if (ended) s.record.cycle.state = "closing";
    await s.receipt(75_000, IN_WEEK1, s[to].shortCode);
    expect(s.overspends()).toEqual(overspends);
    expect(s.deductions()).toEqual(deductions);
    // Every excess that is new or changed is reported once, and so is the removed one of week 2.
    const excesses = () => s.detected().map((e) => (e.payload as { excessVnd: number }).excessVnd);
    expect(excesses().filter((vnd) => vnd > 0)).toHaveLength(overspends.length);
    expect(excesses().filter((vnd) => vnd === 0)).toHaveLength(1);
    await s.receipt(75_000, IN_WEEK1, s[to].shortCode);
    expect(s.overspends()).toEqual(overspends);
    expect(s.detected()).toHaveLength(overspends.length + 1);
  });

  it.each([
    { name: "running", ended: false },
    { name: "ended", ended: true },
  ])("lowers the excess for a part of the gap in a $name cycle", async ({ ended }) => {
    const s = await setup(ROOMY);
    await s.answeredGap(IN_WEEK2);
    await s.closeWeeks(2);
    if (ended) s.record.cycle.state = "closing";
    await s.receipt(10_000, IN_WEEK1, s.second.shortCode);
    expect(s.overspends()).toEqual([[2, "first", 15_000]]);
    expect(s.deductions()).toEqual([[3, "first", 15_000]]);
    expect(s.detected()).toMatchObject([{ payload: { weekIndex: 2, excessVnd: 15_000 } }]);
  });

  /** Closes the cycle with its surplus split; `carry` sends the debt to the next cycle. */
  async function closeCycle(s: Awaited<ReturnType<typeof setup>>, carry: boolean) {
    const store = new MemorySampleBudgetStore(new Map([[s.record.userId, s.record]]));
    s.record.cycle.state = "closing";
    if (carry) {
      s.record.nextDraft = {
        cycle: { ...s.record.cycle, id: "next", state: "draft" },
        categories: s.record.categories.map((c) => ({ ...c, id: `next-${c.id}` })),
      } as never;
    }
    const shares = { savingsPercent: 50, futurePurchasesPercent: 30 };
    await store.closeCycle(
      s.record.userId,
      s.record.cycle.id,
      (r) => {
        const totalVnd = surplusTotalVnd(r);
        return {
          cycleId: r.cycle.id,
          totalVnd,
          ...splitSurplus(totalVnd, 50, 30),
          remainderTarget: "savings",
        };
      },
      NOW,
      carry
        ? (r) => ({
            remainingDebts: [],
            adjustments: r.penaltyDebts.map((d) => ({
              categoryId: `next-${d.categoryId}`,
              weekIndex: 1,
              deductionVnd: d.amountVnd,
            })),
          })
        : undefined,
      shares,
      { needMode: "penalize", deductionPercent: 100 },
    );
  }

  it.each([
    { name: "kept as debt", carry: false },
    { name: "carried to the next cycle", carry: true },
  ])("takes back a last-week excess $name and corrects the surplus", async ({ carry }) => {
    const s = await setup(200_000);
    await s.answeredGap(IN_WEEK4);
    await s.closeWeeks(4);
    expect(s.debtVnd()).toBe(25_000);
    s.second.countsTowardSurplus = false;
    await closeCycle(s, carry);
    const close = s.record.cycleCloses[0]!;
    const before = effectiveAllocation(close).totalVnd;

    await s.receipt(75_000, IN_WEEK4, s.second.shortCode);

    // `second` now has the excess instead, so only its own debt or deduction is left.
    expect(s.overspends()).toEqual([[4, "second", 25_000]]);
    const nextCycle = s.record.limitAdjustments.filter((a) => a.categoryId.startsWith("next-"));
    const owed = [...s.record.penaltyDebts, ...nextCycle.map((a) => ({ ...a }))];
    expect(owed.map((o) => o.categoryId.replace("next-", ""))).toEqual([s.second.id]);
    // `first` has the 75,000 back; `second` does not count toward the surplus.
    expect(effectiveAllocation(close).totalVnd).toBe(before + 75_000);
    expect(effectiveAllocation(close).totalVnd).toBe(surplusTotalVnd(s.record));
    expect(close.allocation.totalVnd).toBe(before);
  });

  it("recomputes a closed first week of the next cycle that took the carried deduction", async () => {
    const s = await setup(200_000);
    await s.answeredGap(IN_WEEK4);
    await s.closeWeeks(4);
    await closeCycle(s, true);
    // The next cycle became current, spent in its first week and closed it under the cut limit.
    const { record } = s;
    const old = { ...record.cycle };
    const oldCategories = record.categories;
    record.pastCycles = [
      { cycle: old, categories: oldCategories, plannedItems: [], publishedPlanWeeks: [] },
    ] as never;
    record.cycle = {
      ...old,
      id: "next",
      sequence: old.sequence + 1,
      state: "running",
      firstDay: "2026-03-30",
      openedAt: "2026-03-30T00:00:00.000Z",
      closedAt: null,
    };
    record.categories = record.nextDraft!.categories;
    record.nextDraft = undefined;
    const target = `next-${s.first.id}`;
    record.transactions.push({
      ...record.transactions[0]!,
      id: "next-spend",
      cycleId: "next",
      bankTransactionRef: "FT-next",
      balanceGap: undefined,
      categoryId: target,
      amountVnd: 40_000,
      occurredAt: "2026-03-31T00:00:00.000Z",
    });
    record.closedWeeks.push({ cycleId: "next", weekIndex: 1 });
    record.overspends.push({
      id: "os-next",
      cycleId: "next",
      weekIndex: 1,
      categoryId: target,
      priority: "need",
      weeklyLimitVnd: 25_000,
      spentVnd: 40_000,
      excessVnd: 15_000,
      announced: true,
    });
    record.limitAdjustments.push({ categoryId: target, weekIndex: 2, deductionVnd: 15_000 });

    await s.receipt(75_000, IN_WEEK4, s.second.shortCode);

    // The 25,000 carried from `first` is gone, so its next week 1 was never over the limit.
    expect(record.overspends.filter((o) => o.categoryId === target)).toEqual([]);
    expect(record.limitAdjustments.filter((a) => a.categoryId === target)).toEqual([]);
  });

  it("funds a claimed exception when the answer to a question books into a closed week", async () => {
    const s = await setup(200_000);
    await s.answeredGap(IN_WEEK2);
    s.record.exceptionClaims.push({
      id: "claim-1",
      cycleId: s.record.cycle.id,
      weekIndex: 1,
      categoryId: s.second.id,
      claimedAt: OPENED.toISOString(),
      state: "claimed",
      fundedVnd: 0,
      announced: false,
    });
    await s.closeWeeks(2);
    await s.unknownAnswered(75_000, IN_WEEK1, s.second.id);
    expect(s.record.exceptionClaims[0]).toMatchObject({ state: "applied", fundedVnd: 25_000 });
    expect(s.overspends()).toEqual([]);
    expect(s.published.filter((e) => e.type === "exception.used")).toHaveLength(1);
  });

  it("funds a claimed exception when a late receipt lands in a closed week", async () => {
    const s = await setup(200_000);
    await s.answeredGap(IN_WEEK2);
    s.record.exceptionClaims.push({
      id: "claim-1",
      cycleId: s.record.cycle.id,
      weekIndex: 1,
      categoryId: s.second.id,
      claimedAt: OPENED.toISOString(),
      state: "claimed",
      fundedVnd: 0,
      announced: false,
    });
    await s.closeWeeks(2);
    await s.receipt(75_000, IN_WEEK1, s.second.shortCode);
    expect(s.record.exceptionClaims[0]).toMatchObject({ state: "applied", fundedVnd: 25_000 });
    expect(s.overspends()).toEqual([]);
  });
});
