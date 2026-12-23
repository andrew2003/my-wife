import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { OverLimitResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionHandler } from "../src/transactions";
import { createWeekClosedHandler, detectOverspends } from "../src/overspend";
import {
  buildOverLimitList,
  buildOverLimitRead,
  createTransactionReclassifier,
  deductionOf,
} from "../src/over-limit";

const NOW = new Date("2026-03-05T10:00:00Z");
const CLOSE = new Date("2026-03-09T00:00:01Z");
const LATER = new Date("2026-03-20T09:00:00Z");
const FIRST_DAY = "2026-03-02";

describe("deductionOf (pure)", () => {
  const cases = [
    { name: "100% takes the whole excess", excess: 50_000, percent: 100, expected: 50_000 },
    { name: "50% halves it", excess: 50_000, percent: 50, expected: 25_000 },
    { name: "0% deducts nothing", excess: 50_000, percent: 0, expected: 0 },
    { name: "rounds half up", excess: 5, percent: 50, expected: 3 },
    { name: "rounds down below half", excess: 1, percent: 49, expected: 0 },
    { name: "zero excess", excess: 0, percent: 100, expected: 0 },
    { name: "one VND over at 100%", excess: 1, percent: 100, expected: 1 },
  ];
  it.each(cases)("$name", ({ excess, percent, expected }) => {
    expect(deductionOf(excess, percent)).toBe(expected);
  });
});

describe("detectOverspends with a deduction percent", () => {
  const row = {
    categoryId: "c1",
    priority: "want" as const,
    kind: "variable" as const,
    weeklyLimitVnd: 100_000,
    spentVnd: 150_000,
  };
  it.each([
    { name: "default is 100%", percent: undefined, deduct: 50_000 },
    { name: "setting 40%", percent: 40, deduct: 20_000 },
    { name: "setting 0%", percent: 0, deduct: 0 },
  ])("$name", ({ percent, deduct }) => {
    const [f] = detectOverspends([row], "penalize", percent);
    expect(f).toMatchObject({ excessVnd: 50_000, deductionVnd: deduct });
  });
});

async function seeded(settings: Record<string, unknown> = {}) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.cycle.state = "running";
  record.cycle.firstDay = FIRST_DAY;
  record.cycle.weeks = 4;
  const category = record.categories.find((c) => c.shortCode === "GT")!;
  category.cycleLimitVnd = 400_000; // weekly 100,000 at the default rounding
  const other = record.categories.find((c) => c.id !== category.id && c.kind === "variable")!;
  other.cycleLimitVnd = 400_000;
  const spend = createTransactionHandler({
    store,
    now: () => NOW,
    newId,
    publish: () => undefined,
  });
  let r = 0;
  const book = async (amount: number, at = NOW) => {
    r += 1;
    await spend({
      id: `ev-${r}`,
      type: "receipt.parsed",
      occurredAt: at.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: {
        receiptId: `r-${r}`,
        bankTransactionRef: `ref-${r}`,
        bankAccountHint: "MAIN",
        direction: "out",
        amountVnd: amount,
        currency: "VND",
        counterparty: null,
        memo: "GT",
        occurredAt: at.toISOString(),
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
    return store.get("u1")!.transactions.at(-1)!;
  };
  const handle = createWeekClosedHandler({
    store,
    now: () => CLOSE,
    publish: () => undefined,
    readSettings: async () => settings,
  });
  const weekClosed = (weekIndexInCycle: number, firstDay: string) =>
    ({
      id: `wc-${weekIndexInCycle}`,
      type: "week.closed",
      occurredAt: CLOSE.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle },
    }) as unknown as EventEnvelope;
  const published: EventEnvelope[] = [];
  const reclassify = createTransactionReclassifier({
    store,
    now: () => LATER,
    readSettings: async () => settings,
    publish: (event) => {
      published.push(event);
    },
  });
  return { store, record, category, other, book, handle, weekClosed, reclassify, published };
}

describe("criterion 1: a want category over its limit", () => {
  it("lists the excess and cuts next week's limit by 100% of it", async () => {
    const s = await seeded();
    await s.book(150_000);
    await s.handle(s.weekClosed(1, FIRST_DAY));
    const list = buildOverLimitList(s.store.get("u1")!);
    expect(list).toEqual([
      {
        cycleId: s.record.cycle.id,
        weekIndex: 1,
        categoryId: s.category.id,
        priority: "want",
        weeklyLimitVnd: 100_000,
        spentVnd: 150_000,
        excessVnd: 50_000,
        deductionVnd: 50_000,
        deductedFromWeekIndex: 2,
        penaltyDebt: false,
      },
    ]);
    expect(s.store.get("u1")!.limitAdjustments).toEqual([
      { categoryId: s.category.id, weekIndex: 2, deductionVnd: 50_000 },
    ]);
  });

  it("uses the configured deduction percent, not a hard-coded 100%", async () => {
    const s = await seeded({ "penalty.overspend_percent": 40 });
    await s.book(150_000);
    await s.handle(s.weekClosed(1, FIRST_DAY));
    expect(s.store.get("u1")!.limitAdjustments).toEqual([
      { categoryId: s.category.id, weekIndex: 2, deductionVnd: 20_000 },
    ]);
    expect(buildOverLimitList(s.store.get("u1")!)[0]).toMatchObject({
      excessVnd: 50_000,
      deductionVnd: 20_000,
    });
  });

  it("marks a last-week excess as penalty debt", async () => {
    const s = await seeded();
    await s.book(150_000, new Date("2026-03-25T10:00:00Z"));
    await s.handle(s.weekClosed(4, "2026-03-23"));
    expect(buildOverLimitList(s.store.get("u1")!)[0]).toMatchObject({
      weekIndex: 4,
      deductionVnd: 50_000,
      deductedFromWeekIndex: null,
      penaltyDebt: true,
    });
  });

  it("lists nothing when no category is over", async () => {
    const s = await seeded();
    await s.book(100_000);
    await s.handle(s.weekClosed(1, FIRST_DAY));
    expect(buildOverLimitList(s.store.get("u1")!)).toEqual([]);
  });
});

describe("criterion 2: a correction after the week closed", () => {
  it("recomputes the excess and the deduction with an audit record", async () => {
    const s = await seeded();
    await s.book(60_000);
    const wrong = await s.book(90_000); // 150,000 in total, 50,000 over
    await s.handle(s.weekClosed(1, FIRST_DAY));

    const result = await s.reclassify("u1", wrong.id, s.other.id);
    expect(result).toBe("reclassified");

    const record = s.store.get("u1")!;
    expect(buildOverLimitList(record)).toEqual([]);
    expect(record.limitAdjustments).toEqual([]);
    const audits = record.audit.filter((a) => a.action === "overspend_recomputed");
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detail).toMatchObject({
      weekIndex: 1,
      transactionId: wrong.id,
      excessBeforeVnd: 50_000,
      excessAfterVnd: 0,
      deductionBeforeVnd: 50_000,
      deductionAfterVnd: 0,
    });
    expect(record.audit.some((a) => a.action === "transaction_reclassified")).toBe(true);
  });

  it("a correction into an over-limit category raises the excess and the deduction", async () => {
    const s = await seeded();
    await s.book(90_000);
    const moved = await s.book(60_000);
    // Book the second one in the other category from the start.
    s.store.get("u1")!.transactions.find((t) => t.id === moved.id)!.categoryId = s.other.id;
    await s.handle(s.weekClosed(1, FIRST_DAY));
    expect(buildOverLimitList(s.store.get("u1")!).map((i) => i.categoryId)).toEqual([]);

    await s.reclassify("u1", moved.id, s.category.id);
    expect(buildOverLimitList(s.store.get("u1")!)).toMatchObject([
      { categoryId: s.category.id, excessVnd: 50_000, deductionVnd: 50_000 },
    ]);
    expect(s.store.get("u1")!.limitAdjustments).toEqual([
      { categoryId: s.category.id, weekIndex: 2, deductionVnd: 50_000 },
    ]);
  });

  it.each([
    { name: "once for a new overspend", repeats: 1 },
    { name: "still once when the correction is repeated", repeats: 2 },
  ])("publishes overspend.detected $name", async ({ repeats }) => {
    const s = await seeded();
    await s.book(90_000);
    const moved = await s.book(60_000);
    s.store.get("u1")!.transactions.find((t) => t.id === moved.id)!.categoryId = s.other.id;
    await s.handle(s.weekClosed(1, FIRST_DAY));
    for (let i = 0; i < repeats; i += 1) await s.reclassify("u1", moved.id, s.category.id);
    const events = s.published.filter((e) => e.type === "overspend.detected");
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      categoryId: s.category.id,
      weekIndex: 1,
      excessVnd: 50_000,
    });
  });

  it("cascades into a later closed week whose limit changed", async () => {
    const s = await seeded();
    await s.book(60_000);
    const wrong = await s.book(90_000); // week 1: 50,000 over, week 2 limit 50,000
    await s.book(80_000, new Date("2026-03-10T10:00:00Z")); // week 2: 30,000 over
    await s.handle(s.weekClosed(1, FIRST_DAY));
    await s.handle(s.weekClosed(2, "2026-03-09"));
    expect(buildOverLimitList(s.store.get("u1")!).map((i) => i.excessVnd)).toEqual([
      50_000, 30_000,
    ]);

    await s.reclassify("u1", wrong.id, s.other.id);
    const list = buildOverLimitList(s.store.get("u1")!);
    expect(list).toEqual([]);
    expect(s.store.get("u1")!.limitAdjustments).toEqual([]);
  });

  it("a transaction in a week that is still open only changes its category", async () => {
    const s = await seeded();
    const open = await s.book(150_000, new Date("2026-03-10T10:00:00Z"));
    expect(await s.reclassify("u1", open.id, s.other.id)).toBe("reclassified");
    const record = s.store.get("u1")!;
    expect(record.transactions.find((t) => t.id === open.id)!.categoryId).toBe(s.other.id);
    expect(record.audit.some((a) => a.action === "overspend_recomputed")).toBe(false);
  });

  it.each([{ name: "unknown transaction", txn: "nope", cat: "x", expected: "not_found" }])(
    "$name",
    async ({ txn, cat, expected }) => {
      const s = await seeded();
      expect(await s.reclassify("u1", txn, cat)).toBe(expected);
    },
  );

  it("rejects an unknown category and a no-op correction without writing", async () => {
    const s = await seeded();
    const t = await s.book(150_000);
    const before = s.store.get("u1")!.audit.length;
    expect(await s.reclassify("u1", t.id, "missing")).toBe("category_not_found");
    expect(await s.reclassify("u1", t.id, s.category.id)).toBe("unchanged");
    expect(s.store.get("u1")!.audit.length).toBe(before);
  });

  it("repeating the same correction changes nothing the second time", async () => {
    const s = await seeded();
    const t = await s.book(150_000);
    await s.handle(s.weekClosed(1, FIRST_DAY));
    await s.reclassify("u1", t.id, s.other.id);
    const count = s.store.get("u1")!.audit.length;
    expect(await s.reclassify("u1", t.id, s.other.id)).toBe("unchanged");
    expect(s.store.get("u1")!.audit.length).toBe(count);
  });
});

describe("the over-limit read with past cycles (ADR 0104)", () => {
  const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

  /** Week 1 of the cycle is 150,000 against 100,000, then the cycle becomes a past one. */
  async function withPastExcess() {
    const s = await seeded();
    await s.book(80_000);
    await s.book(70_000);
    await s.handle(s.weekClosed(1, FIRST_DAY));
    const record = s.store.get("u1")!;
    record.pastCycles = [
      {
        cycle: { ...record.cycle, state: "closed" },
        categories: structuredClone(record.categories),
        plannedItems: [],
        publishedPlanWeeks: [],
      } as never,
    ];
    record.cycle = {
      ...record.cycle,
      id: "c-next",
      sequence: record.cycle.sequence + 1,
      firstDay: "2026-03-30",
      state: "running",
    };
    return { s, record };
  }

  it("lists an earlier cycle's excess with name, short code, receipts and both week dates", async () => {
    const { s, record } = await withPastExcess();
    const items = buildOverLimitRead(record);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      cycleSequence: record.cycle.sequence - 1,
      weekIndex: 1,
      weekFirstDay: "2026-03-02",
      weekLastDay: "2026-03-08",
      categoryId: s.category.id,
      categoryName: s.category.name,
      shortCode: "GT",
      excessVnd: 50_000,
      deductionVnd: 50_000,
      deductedFromWeekIndex: 2,
      deductedFromWeekFirstDay: "2026-03-09",
      receiptCount: 2,
    });
  });

  it("never reads a running-cycle deduction of the same category and week", async () => {
    const { s, record } = await withPastExcess();
    // Week 1 of the running cycle was over too and cut its own week 2.
    record.overspends.push({
      id: "os-new",
      cycleId: "c-next",
      weekIndex: 1,
      categoryId: s.category.id,
      priority: "want",
      weeklyLimitVnd: 100_000,
      spentVnd: 130_000,
      excessVnd: 30_000,
      announced: true,
    });
    record.limitAdjustments = [{ categoryId: s.category.id, weekIndex: 2, deductionVnd: 30_000 }];
    const [running, past] = buildOverLimitRead(record);
    expect(running).toMatchObject({ cycleId: "c-next", deductionVnd: 30_000 });
    expect(past).toMatchObject({
      excessVnd: 50_000,
      deductionVnd: 0,
      deductedFromWeekIndex: null,
      deductedFromWeekFirstDay: null,
    });
  });

  it("an unsent removal of the running cycle hides no earlier deduction", async () => {
    const { s, record } = await withPastExcess();
    record.overspends.push({
      id: "os-gone",
      cycleId: "c-next",
      weekIndex: 1,
      categoryId: s.category.id,
      priority: "want",
      weeklyLimitVnd: 100_000,
      spentVnd: 90_000,
      excessVnd: 0,
      announced: false,
    });
    expect(buildOverLimitRead(record)).toMatchObject([
      { excessVnd: 50_000, deductionVnd: 50_000, deductedFromWeekIndex: 2 },
    ]);
  });

  it("lists the running cycle after the earlier ones, newest cycle first", async () => {
    const { s, record } = await withPastExcess();
    record.overspends.push({
      id: "os-new",
      cycleId: "c-next",
      weekIndex: 1,
      categoryId: s.category.id,
      priority: "want",
      weeklyLimitVnd: 100_000,
      spentVnd: 120_000,
      excessVnd: 20_000,
      announced: true,
    });
    expect(buildOverLimitRead(record).map((i) => [i.cycleId === "c-next", i.excessVnd])).toEqual([
      [true, 20_000],
      [false, 50_000],
    ]);
  });

  it("serves a body that parses with the contract schema", async () => {
    const { s } = await withPastExcess();
    const app = await createApp(config, { store: s.store, now: () => LATER });
    const res = await app.inject({
      method: "GET",
      url: "/budget/over-limit",
      headers: { "x-user-id": "u1" },
    });
    expect(res.statusCode).toBe(200);
    const parsed = OverLimitResponseSchema.parse(res.json());
    expect(parsed.ok && parsed.data.items).toHaveLength(1);
  });
});
