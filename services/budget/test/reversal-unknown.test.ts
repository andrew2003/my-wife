/**
 * A reversal of an unknown purchase that is not booked yet (MW-458, #1082): the money came back,
 * so the balance check reports no unexplained inflow, and the category is restored once the
 * purchase is booked (spec 10 sections 5, 7 and 9).
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { getCategoryBalances } from "../src/transactions";
import type { UnknownReceipt } from "../src/unknown-spend";
import { netHeldReversals } from "../src/reversals";

const OPENED = new Date("2026-03-02T03:00:00Z");
const T0 = "2026-03-02T04:00:00.000Z";
const SPENT_AT = "2026-03-04T05:00:00.000Z";
const BACK_AT = "2026-03-05T05:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const PAST_DEADLINE = new Date("2026-03-09T01:00:00Z");
const START_VND = 5_000_000;
const AMOUNT_VND = 200_000;

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: OPENED.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

async function setup() {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const facts = new Map<string, UnknownReceipt>();
  const rejected = new Set<string>();
  const ingest: { meanwhile?: () => Promise<void> } = {};
  const clock = { at: OPENED };
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => OPENED,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const app = createApp(config, {
    store,
    now: () => clock.at,
    publish: (e: EventEnvelope) => void published.push(e),
    readReceipt: async (_userId: string, receiptId: string) => facts.get(receiptId),
    isReceiptRejected: async (_userId: string, receiptId: string) => {
      const meanwhile = ingest.meanwhile;
      delete ingest.meanwhile;
      await meanwhile?.();
      return rejected.has(receiptId);
    },
  });
  const record = () => store.get("u1")!;
  record().cycle.state = "running";
  record().cycle.firstDay = "2026-03-02";
  record().cycle.weeks = 4;
  record().cycle.openedAt = OPENED.toISOString();
  record().openedAnnounced = true;
  const account = record().accounts.find((a) => a.kind === "spending")!;
  const food = record().categories.find((c) => c.shortCode === "AN")!;

  const arrive = async (receiptId: string, o: Partial<UnknownReceipt> = {}) => {
    facts.set(receiptId, {
      bankTransactionRef: receiptId,
      bankAccountHint: account.code,
      direction: "out",
      amountVnd: AMOUNT_VND,
      occurredAt: SPENT_AT,
      memo: "coffee",
      counterparty: "Shop A",
      ...o,
    });
    await app.onReceiptUnknown(
      event("receipt.unknown", `ev-${receiptId}`, { receiptId, templateFingerprint: "fp" }),
    );
  };
  const reverse = (amountVnd: number, ref = "back", o: Record<string, unknown> = {}) =>
    app.onReceiptParsed(
      event("receipt.parsed", `ev-${ref}`, {
        receiptId: `r-${ref}`,
        bankTransactionRef: ref,
        bankAccountHint: account.code,
        direction: "in",
        amountVnd,
        currency: "VND",
        counterparty: "Shop A",
        memo: "",
        occurredAt: BACK_AT,
        source: "email",
        fxProvisional: false,
        ...o,
      }),
    );
  const answer = async () => {
    const res = await app.inject({
      method: "POST",
      url: `/budget/anomalies/${record().anomalies[0]!.id}/category`,
      headers: { "x-user-id": "u1" },
      payload: { categoryId: food.id },
    });
    expect(res.statusCode).toBe(200);
  };
  const deadline = async () => {
    clock.at = PAST_DEADLINE;
    await app.runUnknownDeadlines(PAST_DEADLINE);
  };
  const snapshot = (balanceVnd: number, takenAt: string) =>
    app.inject({
      method: "POST",
      url: "/budget/balance-snapshots",
      headers: { "x-user-id": "u1" },
      payload: { bankAccountId: account.id, balanceVnd, takenAt },
    });
  const gaps = () =>
    published
      .filter((e) => e.type === "balance.discrepancy_found")
      .map((e) => (e.payload as { differenceVnd: number }).differenceVnd);
  const check = async (delta: number) => {
    await snapshot(START_VND, T0);
    expect((await snapshot(START_VND + delta, T1)).statusCode).toBe(200);
    return gaps();
  };
  const reversals = () => record().transactions.filter((t) => t.transactionType === "refund");
  const purchase = () => record().transactions.find((t) => t.direction === "out");
  /** Net spending of the category the purchase was booked to. */
  const spent = () =>
    getCategoryBalances(record()).find((b) => b.categoryId === purchase()!.categoryId)!.spentVnd;
  const income = () => record().incomePool.map((e) => e.amountVnd);
  return {
    app,
    record,
    food,
    rejected,
    ingest,
    published,
    arrive,
    reverse,
    answer,
    deadline,
    check,
    reversals,
    purchase,
    spent,
    income,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const BOOK: Record<"answer" | "deadline", (s: Setup) => Promise<void>> = {
  answer: (s) => s.answer(),
  deadline: (s) => s.deadline(),
};

const AMOUNTS = [
  { name: "full", back: [AMOUNT_VND], spentVnd: 0, incomeVnd: [] },
  { name: "partial", back: [50_000], spentVnd: 150_000, incomeVnd: [] },
  { name: "two parts", back: [50_000, 150_000], spentVnd: 0, incomeVnd: [] },
  { name: "excess", back: [AMOUNT_VND + 30_000], spentVnd: 0, incomeVnd: [30_000] },
  { name: "repeated beyond", back: [AMOUNT_VND, 40_000], spentVnd: 0, incomeVnd: [40_000] },
];
const CASES = AMOUNTS.flatMap((a) =>
  (["answer", "deadline"] as const).flatMap((by) =>
    (["running", "closing"] as const).map((state) => ({ ...a, by, state })),
  ),
);

async function reverseAll(s: Setup, amounts: readonly number[]) {
  for (const [i, amount] of amounts.entries()) await s.reverse(amount, `back-${i}`);
}
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

describe("a reversal of an unknown purchase", () => {
  it.each(CASES)(
    "arriving while open restores the category once booked: $name, $by, $state",
    async ({ back, spentVnd, incomeVnd, by, state }) => {
      const s = await setup();
      await s.arrive("r1");
      s.record().cycle.state = state;
      await reverseAll(s, back);
      expect(s.reversals()).toHaveLength(back.length);
      expect(s.income()).toEqual(incomeVnd);
      await BOOK[by](s);
      expect(s.spent()).toBe(spentVnd);
      for (const reversal of s.reversals()) {
        expect(reversal.categoryId).toBe(s.purchase()!.categoryId);
        expect(reversal.refundOfTransactionId).toBe(s.purchase()!.id);
      }
      expect(await s.check(-AMOUNT_VND + sum(back))).toEqual([]);
      await s.app.close();
    },
  );

  it.each(CASES)(
    "arriving after the booking restores the category: $name, $by, $state",
    async ({ back, spentVnd, incomeVnd, by, state }) => {
      const s = await setup();
      await s.arrive("r1");
      await BOOK[by](s);
      s.record().cycle.state = state;
      await reverseAll(s, back);
      expect(s.spent()).toBe(spentVnd);
      expect(s.income()).toEqual(incomeVnd);
      expect(await s.check(-AMOUNT_VND + sum(back))).toEqual([]);
      await s.app.close();
    },
  );

  it.each(CASES.filter((c) => c.state === "closing"))(
    "restores the category of a purchase booked late: $name, $by",
    async ({ back, spentVnd, by }) => {
      const s = await setup();
      await s.arrive("r1");
      s.record().cycle.state = "closing";
      Object.assign(s.record().anomalies[0]!, { lateBooking: true });
      await reverseAll(s, back);
      await BOOK[by](s);
      expect(s.spent()).toBe(spentVnd);
      expect(s.reversals().every((r) => r.refundOfTransactionId === s.purchase()!.id)).toBe(true);
      expect(await s.check(-AMOUNT_VND + sum(back))).toEqual([]);
      await s.app.close();
    },
  );

  it.each([AMOUNT_VND, 50_000])(
    "raises no discrepancy while the question is open (%d back)",
    async (back) => {
      const s = await setup();
      await s.arrive("r1");
      await s.reverse(back);
      expect(s.record().anomalies[0]!.state).toBe("open");
      expect(s.record().pendingLegs).toEqual([]);
      expect(await s.check(-AMOUNT_VND + back)).toEqual([]);
      await s.app.close();
    },
  );

  it("is netted in the overview totals before the booking", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.reverse(50_000);
    const res = await s.app.inject({
      method: "GET",
      url: "/budget/overview",
      headers: { "x-user-id": "u1" },
    });
    expect(res.json().data.cycleSpentVnd).toBe(150_000);
    await s.app.close();
  });

  it("is booked and announced once when delivered twice", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.reverse(AMOUNT_VND);
    await s.reverse(AMOUNT_VND);
    expect(s.reversals()).toHaveLength(1);
    expect(s.published.filter((e) => e.type === "txn.recorded")).toHaveLength(1);
    expect(s.record().audit.filter((a) => a.detail.reversalOfRef === "r1")).toHaveLength(1);
    await s.app.close();
  });

  it("restores the category when the purchase is booked while ingest is asked", async () => {
    const s = await setup();
    await s.arrive("r1");
    s.ingest.meanwhile = () => s.answer();
    await s.reverse(AMOUNT_VND);
    expect(s.spent()).toBe(0);
    await s.app.close();
  });

  it("restores the category when a coded reading books the purchase", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.reverse(AMOUNT_VND);
    await s.reverse(AMOUNT_VND, "r1", { direction: "out", memo: "AN", occurredAt: SPENT_AT });
    expect(s.spent()).toBe(0);
    await s.app.close();
  });

  it.each(["cycle_not_running", "earlier_cycle"] as const)(
    "raises no discrepancy for a purchase closed without booking (%s)",
    async (closedReason) => {
      const s = await setup();
      await s.arrive("r1");
      Object.assign(s.record().anomalies[0]!, { state: "resolved", closedReason });
      await s.reverse(AMOUNT_VND);
      expect(s.income()).toEqual([]);
      expect(await s.check(0)).toEqual([]);
      await s.app.close();
    },
  );

  it.each(["cycle_not_running", "earlier_cycle"] as const)(
    "is income in a later cycle than a purchase closed without booking (%s)",
    async (closedReason) => {
      const s = await setup();
      await s.arrive("r1");
      Object.assign(s.record().anomalies[0]!, { state: "resolved", closedReason });
      s.record().cycle.id = "next";
      await s.reverse(AMOUNT_VND);
      expect(s.income()).toEqual([AMOUNT_VND]);
      expect(s.reversals()[0]).toMatchObject({ categoryId: null, restoredVnd: 0 });
      expect(await s.check(0)).toEqual([]);
      await s.app.close();
    },
  );

  it("is income when the purchase belongs to an earlier cycle", async () => {
    const s = await setup();
    await s.arrive("r1");
    Object.assign(s.record().anomalies[0]!, { lateBooking: true, cycleId: "ended" });
    await s.reverse(AMOUNT_VND);
    expect(s.income()).toEqual([AMOUNT_VND]);
    expect(s.reversals()[0]).toMatchObject({ categoryId: null, restoredVnd: 0 });
    expect(await s.check(0)).toEqual([]);
    await s.app.close();
  });

  it.each<{ name: string; prepare: (s: Setup) => void; o: Record<string, unknown> }>([
    { name: "a rejected read", prepare: (s) => void s.rejected.add("r1"), o: {} },
    { name: "another payer", prepare: () => undefined, o: { counterparty: "Shop B" } },
    { name: "money in before the purchase", prepare: () => undefined, o: { occurredAt: T0 } },
  ])("is not matched for $name", async ({ prepare, o }) => {
    const s = await setup();
    await s.arrive("r1");
    prepare(s);
    await s.reverse(AMOUNT_VND, "back", o);
    expect(s.reversals()).toEqual([]);
    await s.app.close();
  });
});

describe("a reversal read before the unknown purchase it returns", () => {
  it.each(CASES.filter((c) => c.state === "running"))(
    "is netted once the purchase arrives: $name, $by",
    async ({ back, spentVnd, incomeVnd, by }) => {
      const s = await setup();
      await reverseAll(s, back);
      expect(s.reversals()).toHaveLength(0);
      await s.arrive("r1");
      expect(s.reversals()).toHaveLength(back.length);
      expect(s.record().pendingLegs).toEqual([]);
      expect(s.income()).toEqual(incomeVnd);
      await BOOK[by](s);
      expect(s.spent()).toBe(spentVnd);
      for (const reversal of s.reversals()) {
        expect(reversal.categoryId).toBe(s.purchase()!.categoryId);
        expect(reversal.refundOfTransactionId).toBe(s.purchase()!.id);
      }
      expect(await s.check(-AMOUNT_VND + sum(back))).toEqual([]);
      await s.app.close();
    },
  );

  it("announces the netted refund once and audits it", async () => {
    const s = await setup();
    await s.reverse(AMOUNT_VND + 30_000);
    await s.arrive("r1");
    await s.arrive("r1");
    expect(s.published.filter((e) => e.type === "txn.recorded")).toHaveLength(1);
    expect(s.published.filter((e) => e.type === "income.recorded")).toHaveLength(1);
    expect(s.record().audit.filter((a) => a.detail.reversalOfRef === "r1")).toHaveLength(1);
    await s.app.close();
  });

  it.each([
    { name: "another payer", o: { counterparty: "Shop B" } },
    { name: "money in before the purchase", o: { occurredAt: T0 } },
  ])("is left held for $name", async ({ o }) => {
    const s = await setup();
    await s.reverse(AMOUNT_VND, "back", o);
    await s.arrive("r1");
    expect(s.reversals()).toEqual([]);
    expect(s.record().pendingLegs).toHaveLength(1);
    await s.app.close();
  });
});

describe("a purchase whose read is rejected after its reversal was recorded", () => {
  it.each([
    { name: "full", back: AMOUNT_VND, incomeVnd: [] },
    { name: "partial", back: 50_000, incomeVnd: [] },
    { name: "excess", back: AMOUNT_VND + 30_000, incomeVnd: [30_000] },
  ])("stays a category-less refund, not income: $name", async ({ back, incomeVnd }) => {
    const s = await setup();
    await s.arrive("r1");
    await s.reverse(back);
    expect(s.reversals()).toHaveLength(1);
    s.rejected.add("r1");
    await s.deadline();
    expect(s.record().anomalies[0]).toMatchObject({
      state: "resolved",
      closedReason: "receipt_rejected",
    });
    expect(s.reversals()[0]).toMatchObject({ categoryId: null, restoredVnd: 0 });
    expect(s.income()).toEqual(incomeVnd);
    const audit = s.record().audit.filter((a) => a.action === "reversal_reevaluated");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ outcome: "not_income" });
    expect(await s.check(back)).toEqual([]);
    await s.app.close();
  });

  it("writes the audit record once when the rejection is delivered again", async () => {
    const s = await setup();
    await s.arrive("r1");
    await s.reverse(AMOUNT_VND);
    s.rejected.add("r1");
    await s.deadline();
    await s.deadline();
    await s.app.runUnknownDeadlines(PAST_DEADLINE);
    expect(s.record().audit.filter((a) => a.action === "reversal_reevaluated")).toHaveLength(1);
    await s.app.close();
  });
});

describe("netHeldReversals", () => {
  const leg = {
    receiptId: "rb",
    bankTransactionRef: "back",
    bankAccountId: "acc",
    direction: "in" as const,
    amountVnd: 50_000,
    occurredAt: BACK_AT,
    memo: "",
    counterparty: "Shop A",
  };
  const anomaly = (ref: string, cycleId: string, payer = "Shop A") =>
    ({
      id: `a-${ref}`,
      kind: "unknown_receipt",
      receiptId: ref,
      cycleId,
      state: "open",
      receipt: {
        bankTransactionRef: ref,
        bankAccountHint: "x",
        direction: "out",
        amountVnd: AMOUNT_VND,
        occurredAt: SPENT_AT,
        memo: "",
        counterparty: payer,
      },
    }) as never;
  const run = (state: string, anomalies: unknown[]) => {
    const record = {
      userId: "u1",
      cycle: { id: "c2", state },
      pendingLegs: [{ ...leg }],
      transactions: [],
      fundings: [],
      anomalies,
      incomePool: [],
      audit: [],
    } as never as Parameters<typeof netHeldReversals>[0];
    for (const a of anomalies) netHeldReversals(record, a as never, OPENED);
    return record;
  };

  it.each([
    { state: "running", cycle: "c2", netted: true, restored: 50_000, income: [] },
    { state: "closing", cycle: "c2", netted: true, restored: 50_000, income: [] },
    { state: "closed", cycle: "c2", netted: true, restored: 50_000, income: [] },
    { state: "running", cycle: "c1", netted: true, restored: 0, income: [50_000] },
    { state: "closing", cycle: "c1", netted: false, restored: 0, income: [] },
    { state: "closed", cycle: "c1", netted: false, restored: 0, income: [] },
  ])("$state cycle, purchase of $cycle", ({ state, cycle, netted, restored, income }) => {
    const record = run(state, [anomaly("p1", cycle)]);
    expect(record.transactions).toHaveLength(netted ? 1 : 0);
    expect(record.pendingLegs).toHaveLength(netted ? 0 : 1);
    if (netted) expect(record.transactions[0]!.restoredVnd).toBe(restored);
    expect(record.incomePool.map((e) => e.amountVnd)).toEqual(income);
  });

  it("nets a leg to the right one of two purchases of the same payer", () => {
    const older = anomaly("p1", "c2");
    (older as { receipt: { occurredAt: string } }).receipt.occurredAt = "2026-03-03T05:00:00.000Z";
    const record = run("running", [older, anomaly("p2", "c2")]);
    expect(record.transactions.map((t) => t.reversalOfRef)).toEqual(["p2"]);
    expect(record.pendingLegs).toEqual([]);
  });

  it("ignores a purchase of another payer", () => {
    const record = run("running", [anomaly("p1", "c2", "Shop B")]);
    expect(record.transactions).toEqual([]);
    expect(record.pendingLegs).toHaveLength(1);
  });
});

describe("a reversal of an open unknown purchase while the cycle awaits funds (MW-464)", () => {
  const amounts = [
    { name: "full", back: [AMOUNT_VND], incomeVnd: [] as number[] },
    { name: "partial", back: [50_000], incomeVnd: [] as number[] },
    { name: "excess", back: [AMOUNT_VND + 30_000], incomeVnd: [30_000] },
  ];
  it.each(amounts)("is netted and explains the inflow: $name", async ({ back, incomeVnd }) => {
    const s = await setup();
    await s.arrive("r1");
    s.record().cycle.state = "awaiting_funds";
    await reverseAll(s, back);
    expect(s.reversals()).toHaveLength(back.length);
    expect(s.income()).toEqual(incomeVnd);
    expect(s.record().pendingLegs).toEqual([]);
    expect(await s.check(-AMOUNT_VND + sum(back))).toEqual([]);
    await s.app.close();
  });

  it("is booked once when delivered twice", async () => {
    const s = await setup();
    await s.arrive("r1");
    s.record().cycle.state = "awaiting_funds";
    await s.reverse(AMOUNT_VND);
    await s.reverse(AMOUNT_VND);
    expect(s.reversals()).toHaveLength(1);
    await s.app.close();
  });

  it("does not match another payer", async () => {
    const s = await setup();
    await s.arrive("r1");
    s.record().cycle.state = "awaiting_funds";
    await s.reverse(AMOUNT_VND, "back", { counterparty: "Shop B" });
    expect(s.reversals()).toEqual([]);
    await s.app.close();
  });
});
