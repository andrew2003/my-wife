/**
 * Spending made before a cycle ended whose bank mail arrives after the cycle left `running`
 * (MW-438, spec 10 section 8): it counts in its week, in overspend and in the surplus.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { buildBudgetSheet } from "../src/budget-sheet";
import { buildHistory } from "../src/history";
import { createPersistentBudgetStore, type LedgerRepository } from "../src/ledger-store";
import { createNextCycleDrafter } from "../src/next-cycle";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetRecord,
  type SampleBudgetStore,
} from "../src/onboarding";
import { buildOverLimitList } from "../src/over-limit";
import { promoteNextDraft } from "../src/promote-cycle";
import { effectiveAllocation } from "../src/surplus";
import { readWishlistPool } from "../src/wishlist";

/** Four weeks from Monday 2026-03-02; the last local day is Sunday 2026-03-29. */
const START = new Date("2026-03-02T03:00:00Z");
const DRAFT_AT = new Date("2026-03-24T03:00:00Z");
const AFTER = new Date("2026-03-30T06:00:00Z");
const LAST_WEEK = "2026-03-25T05:00:00Z";

type Settings = Partial<Record<SettingKey, unknown>>;

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: START.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const mail = (ref: string, amountVnd: number, occurredAt: string, memo = "AN") =>
  event("receipt.parsed", `ev-${ref}`, {
    receiptId: `r-${ref}`,
    bankTransactionRef: ref,
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd,
    currency: "VND",
    counterparty: null,
    memo,
    occurredAt,
    source: "email",
    fxProvisional: false,
  });

/** A running cycle whose food category has 1,000,000 a week. */
async function setup(
  settings: Settings = {},
  store: SampleBudgetStore = new MemorySampleBudgetStore(),
) {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const fail = { type: "" };
  const hook = { onPublish: undefined as ((e: EventEnvelope) => Promise<void>) | undefined };
  const publish = async (e: EventEnvelope) => {
    if (e.type === fail.type) throw new Error("bus down");
    published.push(e);
    await hook.onPublish?.(e);
  };
  const clock = { at: START };
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const app = await createApp(config, {
    store,
    now: () => clock.at,
    publish,
    readSettings: async () => settings,
  });
  return { store, newId, published, fail, hook, clock, app };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function prepare(r: SampleBudgetRecord) {
  r.cycle.state = "running";
  r.cycle.firstDay = "2026-03-02";
  r.cycle.weeks = 4;
  r.cycle.openedAt = START.toISOString();
  r.plan = undefined;
  food(r).cycleLimitVnd = 4_000_000;
}

async function running(s: Setup) {
  const record = (await s.store.find("u1"))!;
  prepare(record);
  return record;
}

const food = (r: Pick<SampleBudgetRecord, "categories">) =>
  r.categories.find((c) => c.shortCode === "AN")!;

const draft = (s: Setup) =>
  createNextCycleDrafter({
    store: s.store,
    now: () => DRAFT_AT,
    newId: s.newId,
    publish: () => undefined,
  })({ userId: "u1" });

async function close(s: Setup) {
  s.clock.at = AFTER;
  await s.app.runDueCycleCloses(AFTER);
}

const deliver = (s: Setup, e: EventEnvelope) => s.app.onReceiptParsed(e);
const ofType = (s: Setup, type: string) => s.published.filter((e) => e.type === type);
const record = async (s: Setup) => (await s.store.find("u1"))!;

/** Surplus of a cycle in which nothing was spent. */
async function untouchedSurplusVnd() {
  const s = await setup();
  await running(s);
  await close(s);
  return (await record(s)).cycleCloses[0]!.allocation.totalVnd;
}

const parts = (a: { savingsVnd: number; futurePurchasesVnd: number; remainderVnd: number }) =>
  a.savingsVnd + a.futurePurchasesVnd + a.remainderVnd;

describe("a purchase of the last week whose mail arrives after the close", () => {
  const cases: {
    name: string;
    amountVnd: number;
    excessVnd: number;
    reducedVnd: number;
    percent?: number;
    penaltyVnd: number;
  }[] = [
    {
      name: "within the week limit",
      amountVnd: 300_000,
      excessVnd: 0,
      reducedVnd: 300_000,
      penaltyVnd: 0,
    },
    {
      name: "over the week limit",
      amountVnd: 1_200_000,
      excessVnd: 200_000,
      reducedVnd: 1_200_000,
      penaltyVnd: 200_000,
    },
    {
      name: "user percent",
      amountVnd: 1_200_000,
      excessVnd: 200_000,
      reducedVnd: 1_200_000,
      percent: 50,
      penaltyVnd: 100_000,
    },
    {
      name: "over the whole cycle limit",
      amountVnd: 4_500_000,
      excessVnd: 3_500_000,
      reducedVnd: 4_000_000,
      penaltyVnd: 3_500_000,
    },
  ];

  it.each(cases)("$name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup(
      c.percent === undefined ? {} : { "penalty.overspend_percent": c.percent },
    );
    const r = await running(s);
    await close(s);
    const original = { ...r.cycleCloses[0]!.allocation };

    await deliver(s, mail("late", c.amountVnd, LAST_WEEK));
    await deliver(s, mail("late", c.amountVnd, LAST_WEEK));

    expect(r.cycle.state).toBe("closed");
    expect(r.transactions).toMatchObject([
      { cycleId: r.cycle.id, amountVnd: c.amountVnd, categoryId: food(r).id },
    ]);
    expect(ofType(s, "txn.recorded")).toHaveLength(1);
    expect(buildHistory(r, 1_000).weeks[0]).toMatchObject({
      weekIndex: 4,
      spentVnd: c.amountVnd,
      overLimitVnd: c.excessVnd,
      penaltyVnd: c.penaltyVnd,
    });
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual(
      c.excessVnd ? [expect.objectContaining({ weekIndex: 4, excessVnd: c.excessVnd })] : [],
    );
    expect(r.penaltyDebts.reduce((sum, d) => sum + d.amountVnd, 0)).toBe(c.penaltyVnd);
    // The closed allocation is never edited; the correction is appended next to it.
    const closed = r.cycleCloses[0]!;
    expect(closed.allocation).toEqual(original);
    const now = effectiveAllocation(closed);
    expect(now.totalVnd).toBe(base - c.reducedVnd);
    expect(parts(now)).toBe(now.totalVnd);
    expect(closed.corrections).toHaveLength(1);
    const surplusTab = buildBudgetSheet(r, AFTER, 1_000, "surplus").tabs.surplus!;
    const shown = surplusTab.find((row) => row.entityId === `surplus:${r.cycle.id}`)!;
    expect(shown.cells.find((c) => c.field === "totalVnd")!.value).toBe(now.totalVnd);
    expect(readWishlistPool(r).savedPoolVnd - now.futurePurchasesVnd).toBe(
      readWishlistPool({ ...r, cycleCloses: [] }).savedPoolVnd + readWishlistPool(r).plannedVnd,
    );
    const actions = r.audit.map((a) => a.action);
    expect(actions.filter((a) => a === "surplus_corrected")).toHaveLength(1);
    expect(actions.filter((a) => a === "overspend_recomputed")).toHaveLength(c.excessVnd ? 1 : 0);
  });

  it("keeps the split percentages of the close, whatever the user changes later", async () => {
    const settings: Settings = {
      "budget.surplus_share_savings_percent": 50,
      "budget.surplus_share_future_purchases_percent": 30,
    };
    const s = await setup(settings);
    const r = await running(s);
    await close(s);
    settings["budget.surplus_share_savings_percent"] = 10;
    await deliver(s, mail("late", 300_001, LAST_WEEK));
    const now = effectiveAllocation(r.cycleCloses[0]!);
    expect(now.savingsVnd).toBe(Math.floor((now.totalVnd * 50) / 100));
    expect(now.futurePurchasesVnd).toBe(Math.floor((now.totalVnd * 30) / 100));
    expect(parts(now)).toBe(now.totalVnd);
  });

  const terms: {
    name: string;
    priority?: "need";
    atClose: Settings;
    later: Settings;
    deductionVnd: number;
  }[] = [
    {
      name: "percent lowered after the close",
      atClose: { "penalty.overspend_percent": 100 },
      later: { "penalty.overspend_percent": 10 },
      deductionVnd: 200_000,
    },
    {
      name: "percent raised after the close",
      atClose: { "penalty.overspend_percent": 50 },
      later: { "penalty.overspend_percent": 100 },
      deductionVnd: 100_000,
    },
    {
      name: "need mode switched to warn only after the close",
      priority: "need",
      atClose: { "penalty.need_overspend_mode": "penalize" },
      later: { "penalty.need_overspend_mode": "warn_only" },
      deductionVnd: 200_000,
    },
    {
      name: "need mode switched to penalize after the close",
      priority: "need",
      atClose: { "penalty.need_overspend_mode": "warn_only" },
      later: { "penalty.need_overspend_mode": "penalize" },
      deductionVnd: 0,
    },
  ];

  it.each(terms)("keeps the terms of the close: $name", async (c) => {
    const settings: Settings = { ...c.atClose };
    const s = await setup(settings);
    const r = await running(s);
    if (c.priority) food(r).priority = c.priority;
    await close(s);
    Object.assign(settings, c.later);

    await deliver(s, mail("late", 1_200_000, LAST_WEEK));

    expect(r.penaltyDebts.reduce((sum, d) => sum + d.amountVnd, 0)).toBe(c.deductionVnd);
    expect(buildHistory(r, 1_000).weeks[0]).toMatchObject({ penaltyVnd: c.deductionVnd });
  });

  it("a cycle closed before its terms were kept follows the settings", async () => {
    const settings: Settings = {};
    const s = await setup(settings);
    const r = await running(s);
    await close(s);
    delete r.cycleCloses[0]!.overspendTerms;
    settings["penalty.overspend_percent"] = 10;
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    expect(r.penaltyDebts.reduce((sum, d) => sum + d.amountVnd, 0)).toBe(20_000);
  });

  it("an earlier week: the deduction moves to the following week", async () => {
    const s = await setup();
    const r = await running(s);
    await close(s);
    await deliver(s, mail("late", 1_100_000, "2026-03-11T05:00:00Z"));
    expect(r.limitAdjustments).toEqual([
      { categoryId: food(r).id, weekIndex: 3, deductionVnd: 100_000 },
    ]);
    expect(buildOverLimitList(r)).toEqual([
      expect.objectContaining({ weekIndex: 2, excessVnd: 100_000, deductedFromWeekIndex: 3 }),
    ]);
  });

  it("adds to what the week already had over the limit", async () => {
    const s = await setup();
    const r = await running(s);
    await deliver(s, mail("early", 1_100_000, LAST_WEEK));
    await draft(s);
    await close(s);
    await deliver(s, mail("late", 50_000, LAST_WEEK));
    const next = food(r.nextDraft!);
    expect(r.limitAdjustments.filter((a) => a.categoryId === next.id)).toEqual([
      { categoryId: next.id, weekIndex: 1, deductionVnd: 100_000 },
      { categoryId: next.id, weekIndex: 1, deductionVnd: 50_000 },
    ]);
    expect(r.penaltyDebts).toEqual([]);
    expect(buildOverLimitList(r)).toEqual([
      expect.objectContaining({ excessVnd: 150_000, deductionVnd: 150_000 }),
    ]);
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual([
      expect.objectContaining({ excessVnd: 100_000 }),
      expect.objectContaining({ excessVnd: 150_000 }),
    ]);
  });

  it("is still counted after the next cycle became the current one", async () => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    const r = await running(s);
    const oldId = r.cycle.id;
    const oldFood = food(r);
    await draft(s);
    await close(s);
    expect(promoteNextDraft(r, r.nextDraft!.cycle.id, "c2", AFTER)).toBe(true);
    r.cycle.state = "running";
    r.cycle.openedAt = AFTER.toISOString();

    await deliver(s, mail("late", 1_200_000, LAST_WEEK));

    expect(r.transactions).toMatchObject([{ cycleId: oldId, categoryId: oldFood.id }]);
    expect(r.limitAdjustments).toEqual([
      { categoryId: food(r).id, weekIndex: 1, deductionVnd: 200_000 },
    ]);
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual([
      expect.objectContaining({ cycleId: oldId, weekIndex: 4, excessVnd: 200_000 }),
    ]);
    expect(buildHistory(r, 1_000).weeks[0]).toMatchObject({
      cycleId: oldId,
      spentVnd: 1_200_000,
      penaltyVnd: 200_000,
    });
    expect(effectiveAllocation(r.cycleCloses[0]!).totalVnd).toBe(base - 1_200_000);
  });
});

describe("while the cycle is closing", () => {
  it("is in the surplus and the last-week excess of the close", async () => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    const r = await running(s);
    s.fail.type = "cycle.closing";
    await close(s);
    expect(r.cycle.state).toBe("closing");
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    s.fail.type = "";
    await close(s);
    expect(r.cycle.state).toBe("closed");
    expect(r.cycleCloses[0]!.allocation.totalVnd).toBe(base - 1_200_000);
    expect(r.cycleCloses[0]!.corrections).toBeUndefined();
    expect(r.penaltyDebts).toMatchObject([{ amountVnd: 200_000 }]);
    expect(ofType(s, "overspend.detected")).toHaveLength(1);
  });

  it("is not allocated as surplus when it arrives while the split is being stored", async () => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    const r = await running(s);
    const closeCycle = s.store.closeCycle.bind(s.store);
    s.store.closeCycle = async (...args) => {
      await deliver(s, mail("late", 300_000, LAST_WEEK));
      return closeCycle(...args);
    };
    await close(s);
    expect(r.transactions).toHaveLength(1);
    expect(effectiveAllocation(r.cycleCloses[0]!).totalVnd).toBe(base - 300_000);
    expect(ofType(s, "surplus.allocated")[0]!.payload).toMatchObject({ totalVnd: base - 300_000 });
  });

  it("is booked when the cycle leaves running during the delivery", async () => {
    const s = await setup();
    const r = await running(s);
    const book = s.store.recordTransaction.bind(s.store);
    s.store.recordTransaction = async (...args) => {
      r.cycle.state = "closing";
      return book(...args);
    };
    await deliver(s, mail("late", 100_000, LAST_WEEK));
    expect(r.transactions).toMatchObject([{ amountVnd: 100_000 }]);
    expect(r.heldReceipts ?? []).toEqual([]);
  });
});

describe("what a late mail must not do", () => {
  it.each([
    { name: "a purchase after the last local day", at: "2026-03-29T17:30:00Z" },
    { name: "a purchase before the cycle opened", at: "2026-03-01T05:00:00Z" },
  ])("$name does not change the closed cycle", async ({ at }) => {
    const s = await setup();
    const r = await running(s);
    await close(s);
    await deliver(s, mail("late", 1_200_000, at));
    expect(r.transactions).toEqual([]);
    expect(r.cycleCloses[0]!.corrections).toBeUndefined();
    expect(r.overspends).toEqual([]);
  });

  it("publishes what a failed publish still owes on redelivery, once", async () => {
    const s = await setup();
    const r = await running(s);
    await close(s);
    s.fail.type = "overspend.detected";
    await expect(deliver(s, mail("late", 1_200_000, LAST_WEEK))).rejects.toThrow();
    s.fail.type = "";
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    expect(ofType(s, "overspend.detected")).toHaveLength(1);
    expect(ofType(s, "txn.recorded")).toHaveLength(1);
    expect(r.cycleCloses[0]!.corrections).toHaveLength(1);
    expect(r.penaltyDebts).toHaveLength(1);
  });

  it("announces the corrected surplus when the first announcement was still owed", async () => {
    const s = await setup();
    const r = await running(s);
    s.fail.type = "surplus.allocated";
    await close(s);
    await deliver(s, mail("late", 300_000, LAST_WEEK));
    s.fail.type = "";
    await close(s);
    expect(ofType(s, "surplus.allocated").map((e) => e.payload)).toEqual([
      effectiveAllocation(r.cycleCloses[0]!),
    ]);
  });
});

describe("over the persistent store", () => {
  it("books and corrects in one write", async () => {
    const rows = new Map<string, string>();
    const read = (id: string) => {
      const row = rows.get(id);
      return row ? (JSON.parse(row) as SampleBudgetRecord) : undefined;
    };
    const repository = {
      read: async (id: string) => read(id),
      readAll: async () => [...rows.keys()].map((id) => read(id)!),
      insert: async (r: SampleBudgetRecord) => {
        if (rows.has(r.userId)) return false;
        rows.set(r.userId, JSON.stringify(r));
        return true;
      },
      update: async <T>(id: string, change: (r: SampleBudgetRecord | undefined) => Promise<T>) => {
        const r = read(id);
        const result = await change(r);
        if (r) rows.set(id, JSON.stringify(r));
        return result;
      },
      deferWeekClose: async () => undefined,
      listDeferredWeekCloses: async () => [],
      removeDeferredWeekClose: async () => undefined,
    } as unknown as LedgerRepository;
    const s = await setup({}, createPersistentBudgetStore(repository));
    const r = read("u1")!;
    prepare(r);
    rows.set("u1", JSON.stringify(r));
    await close(s);
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    expect(read("u1")!.transactions).toHaveLength(1);
    expect(read("u1")!.cycleCloses[0]!.corrections).toHaveLength(1);
    expect(read("u1")!.overspends).toMatchObject([{ announced: true }]);
  });
});

/** A closed-over-the-boundary case: only food and travel count toward the surplus. */
describe("spending booked after the end while the cycle was still running", () => {
  /** Monday 03:00 in Vietnam: after the last local day, before the UTC boundary of the close. */
  const AFTER_END = "2026-03-29T20:00:00Z";
  const travel = (r: SampleBudgetRecord) => r.categories.find((c) => c.shortCode === "DL")!;

  const cases = [
    { name: "one category already overspent", monday: 3_900_000, late: 500_000, reduced: 100_000 },
    { name: "both have room", monday: 1_000_000, late: 500_000, reduced: 500_000 },
    { name: "nothing left to reduce", monday: 4_100_000, late: 500_000, reduced: 0 },
  ];

  it.each(cases)("$name", async (c) => {
    const s = await setup();
    const r = await running(s);
    for (const x of r.categories) x.countsTowardSurplus = false;
    food(r).countsTowardSurplus = true;
    travel(r).countsTowardSurplus = true;
    travel(r).cycleLimitVnd = 1_000_000;
    s.clock.at = new Date("2026-03-29T21:00:00Z");
    await deliver(s, mail("monday", c.monday, AFTER_END));
    await close(s);
    const atClose = r.cycleCloses[0]!.allocation.totalVnd;
    expect(atClose).toBe(Math.max(0, 4_000_000 - c.monday) + 1_000_000);
    await deliver(s, mail("late", c.late, LAST_WEEK));
    expect(effectiveAllocation(r.cycleCloses[0]!).totalVnd).toBe(atClose - c.reduced);
  });
});

describe("an exception claimed before the close of a week that showed no excess yet", () => {
  const fund = (r: SampleBudgetRecord) => r.categories.find((c) => c.shortCode === "DP")!;

  interface Case {
    name: string;
    fundVnd: number;
    at: string;
    early?: number;
    late: number[];
    fundedVnd: number;
    excess: [number, number][];
  }
  const cases: Case[] = [
    {
      name: "covered",
      fundVnd: 500_000,
      at: LAST_WEEK,
      late: [1_200_000],
      fundedVnd: 200_000,
      excess: [],
    },
    {
      name: "fund covers part",
      fundVnd: 150_000,
      at: LAST_WEEK,
      late: [1_200_000],
      fundedVnd: 150_000,
      excess: [[4, 50_000]],
    },
    {
      name: "fund empty",
      fundVnd: 0,
      at: LAST_WEEK,
      late: [1_200_000],
      fundedVnd: 0,
      excess: [[4, 200_000]],
    },
    {
      name: "two late mails",
      fundVnd: 500_000,
      at: LAST_WEEK,
      late: [1_200_000, 100_000],
      fundedVnd: 300_000,
      excess: [],
    },
    {
      name: "applied at the close, then more",
      fundVnd: 500_000,
      at: LAST_WEEK,
      early: 1_100_000,
      late: [100_000],
      fundedVnd: 200_000,
      excess: [],
    },
  ];

  /** The same spending, the late part arriving before or after the close. */
  async function play(c: Case, late: boolean) {
    const s = await setup();
    const r = await running(s);
    fund(r).cycleLimitVnd = c.fundVnd;
    fund(r).countsTowardSurplus = true;
    r.exceptionClaims.push({
      id: "claim-1",
      cycleId: r.cycle.id,
      weekIndex: 4,
      categoryId: food(r).id,
      claimedAt: LAST_WEEK,
      state: "claimed",
      fundedVnd: 0,
      announced: false,
    });
    if (c.early) await deliver(s, mail("early", c.early, c.at));
    const rest = async () => {
      for (const [i, amount] of c.late.entries()) await deliver(s, mail(`l${i}`, amount, c.at));
    };
    if (!late) await rest();
    await close(s);
    if (late) await rest();
    return { s, r };
  }

  it.each(cases)("$name", async (c) => {
    const onTime = await play(c, false);
    const { s, r } = await play(c, true);
    expect(r.exceptionClaims[0]!.fundedVnd).toBe(c.fundedVnd);
    expect(r.overspends.map((o) => [o.weekIndex, o.excessVnd])).toEqual(c.excess);
    const debt = (x: SampleBudgetRecord) => x.penaltyDebts.reduce((a, d) => a + d.amountVnd, 0);
    expect(debt(r)).toBe(debt(onTime.r));
    expect(effectiveAllocation(r.cycleCloses[0]!).totalVnd).toBe(
      effectiveAllocation(onTime.r.cycleCloses[0]!).totalVnd,
    );
    const used = ofType(s, "exception.used");
    if (c.fundedVnd > 0) {
      expect(used.at(-1)!.payload).toMatchObject({ excessVnd: c.fundedVnd });
      expect(r.exceptionClaims[0]).toMatchObject({ state: "applied", announced: true });
      expect(r.audit.some((a) => a.action === "exception_used")).toBe(true);
    } else {
      expect(used).toEqual([]);
    }
  });

  it("is not revived once the quota was used for another claim", async () => {
    const s = await setup({ "budget.exceptions_per_cycle": 1 });
    const r = await running(s);
    fund(r).cycleLimitVnd = 500_000;
    const claim = { cycleId: r.cycle.id, claimedAt: LAST_WEEK, announced: false };
    r.exceptionClaims.push(
      { ...claim, id: "a", weekIndex: 4, categoryId: food(r).id, state: "claimed", fundedVnd: 0 },
      { ...claim, id: "b", weekIndex: 1, categoryId: "other", state: "applied", fundedVnd: 0 },
    );
    await close(s);
    await deliver(s, mail("late", 1_200_000, LAST_WEEK));
    expect(r.exceptionClaims[0]).toMatchObject({ state: "released", fundedVnd: 0 });
    expect(r.overspends).toMatchObject([{ excessVnd: 200_000 }]);
  });

  it("also covers a later week that the added deduction pushed over", async () => {
    const s = await setup();
    const r = await running(s);
    fund(r).cycleLimitVnd = 500_000;
    await deliver(s, mail("w3", 1_000_000, "2026-03-18T05:00:00Z"));
    r.exceptionClaims.push({
      id: "claim-3",
      cycleId: r.cycle.id,
      weekIndex: 3,
      categoryId: food(r).id,
      claimedAt: LAST_WEEK,
      state: "claimed",
      fundedVnd: 0,
      announced: false,
    });
    await close(s);
    await deliver(s, mail("late", 1_100_000, "2026-03-11T05:00:00Z"));
    expect(r.exceptionClaims[0]).toMatchObject({ state: "applied", fundedVnd: 100_000 });
    expect(r.overspends.map((o) => [o.weekIndex, o.excessVnd])).toEqual([[2, 100_000]]);
  });
});

describe("a second late mail arriving while the first overspend is being published", () => {
  it.each(["overspend.detected", "exception.used"])("during %s", async (type) => {
    const s = await setup();
    const r = await running(s);
    if (type === "exception.used") {
      r.categories.find((c) => c.shortCode === "DP")!.cycleLimitVnd = 500_000;
      r.exceptionClaims.push({
        id: "claim-1",
        cycleId: r.cycle.id,
        weekIndex: 4,
        categoryId: food(r).id,
        claimedAt: LAST_WEEK,
        state: "claimed",
        fundedVnd: 0,
        announced: false,
      });
    }
    await close(s);
    s.hook.onPublish = async (e) => {
      if (e.type !== type) return;
      s.hook.onPublish = undefined;
      await deliver(s, mail("second", 50_000, LAST_WEEK));
    };
    await deliver(s, mail("first", 1_200_000, LAST_WEEK));
    const amounts = ofType(s, type).map((e) => (e.payload as { excessVnd: number }).excessVnd);
    expect(amounts).toEqual([200_000, 250_000]);
  });
});
