/**
 * A purchase with an unknown layout, made before the cycle ended, whose mail arrives after the
 * cycle left `running` (MW-444, spec 10 sections 7 and 8): once booked it counts in its week,
 * in overspend and in the surplus.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { buildHistory } from "../src/history";
import { createNextCycleDrafter } from "../src/next-cycle";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetRecord,
} from "../src/onboarding";
import { buildOverview } from "../src/overview";
import { promoteNextDraft } from "../src/promote-cycle";
import { effectiveAllocation } from "../src/surplus";
import type { UnknownReceipt } from "../src/unknown-spend";

/** Four weeks from Monday 2026-03-02; the last local day is Sunday 2026-03-29. */
const START = new Date("2026-03-02T03:00:00Z");
const AFTER = new Date("2026-03-30T06:00:00Z");
const PAST_DEADLINE = new Date("2026-04-03T06:00:00Z");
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

const unknown = (ref: string) =>
  event("receipt.unknown", `ev-${ref}`, {
    receiptId: `r-${ref}`,
    templateFingerprint: "f",
    sender: "bank",
  });

const food = (r: Pick<SampleBudgetRecord, "categories">) =>
  r.categories.find((c) => c.shortCode === "AN")!;

async function setup(settings: Settings = {}) {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const fail = { type: "" };
  const facts = new Map<string, UnknownReceipt>();
  const read = { error: false };
  const clock = { at: START };
  const store = new MemorySampleBudgetStore();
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
    publish: async (e: EventEnvelope) => {
      if (e.type === fail.type) throw new Error("bus down");
      published.push(e);
    },
    readSettings: async () => settings,
    readReceipt: async (_userId: string, receiptId: string) => {
      if (read.error) throw new Error("ingest down");
      return facts.get(receiptId);
    },
  });
  const r = (await store.find("u1"))!;
  r.cycle.state = "running";
  r.cycle.firstDay = "2026-03-02";
  r.cycle.weeks = 4;
  r.cycle.openedAt = START.toISOString();
  r.plan = undefined;
  // Food is the only `want` category, so the deadline books there.
  for (const c of r.categories) {
    if (c.priority === "want") c.priority = "need";
  }
  Object.assign(food(r), { cycleLimitVnd: 4_000_000, priority: "want", wantOrder: 0 });
  return { store, newId, published, fail, facts, read, clock, app, r };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function know(s: Setup, ref: string, amountVnd: number, occurredAt: string) {
  s.facts.set(`r-${ref}`, {
    bankTransactionRef: ref,
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd,
    occurredAt,
    memo: "coffee",
    counterparty: null,
  });
}

async function arrive(s: Setup, ref: string, amountVnd: number, occurredAt = LAST_WEEK) {
  know(s, ref, amountVnd, occurredAt);
  await s.app.onReceiptUnknown(unknown(ref));
}

async function close(s: Setup) {
  s.clock.at = AFTER;
  await s.app.runDueCycleCloses(AFTER);
}

const answer = async (s: Setup, anomalyId: string, categoryId: string) =>
  s.app.inject({
    method: "POST",
    url: `/budget/anomalies/${anomalyId}/category`,
    headers: { "x-user-id": "u1" },
    payload: { categoryId },
  });

async function deadline(s: Setup) {
  s.clock.at = PAST_DEADLINE;
  await s.app.runUnknownDeadlines(PAST_DEADLINE);
}

const book = {
  answer: async (s: Setup) => {
    const a = s.r.anomalies.at(-1)!;
    const category = a.cycleId === s.r.cycle.id ? food(s.r) : food(s.r.pastCycles![0]!);
    expect((await answer(s, a.id, category.id)).statusCode).toBe(200);
  },
  deadline,
};

const ofType = (s: Setup, type: string) => s.published.filter((e) => e.type === type);

async function untouchedSurplusVnd() {
  const s = await setup();
  await close(s);
  return s.r.cycleCloses[0]!.allocation.totalVnd;
}

const parts = (a: { savingsVnd: number; futurePurchasesVnd: number; remainderVnd: number }) =>
  a.savingsVnd + a.futurePurchasesVnd + a.remainderVnd;

describe("an unknown purchase of the last week whose mail arrives after the close", () => {
  const amounts = [
    { name: "within the week limit", amountVnd: 300_000, excessVnd: 0, reducedVnd: 300_000 },
    {
      name: "over the week limit",
      amountVnd: 1_200_000,
      excessVnd: 200_000,
      reducedVnd: 1_200_000,
    },
    {
      name: "over the whole cycle limit",
      amountVnd: 4_500_000,
      excessVnd: 3_500_000,
      reducedVnd: 4_000_000,
    },
  ];
  const cases = amounts.flatMap((a) =>
    (["answer", "deadline"] as const).map((by) => ({ ...a, by })),
  );

  it.each(cases)("$name, booked by $by", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    await close(s);
    const original = { ...s.r.cycleCloses[0]!.allocation };

    await arrive(s, "late", c.amountVnd);
    await s.app.onReceiptUnknown(unknown("late"));

    // Asked, not booked: the closed split is unchanged until then.
    expect(s.r.anomalies).toMatchObject([{ state: "open", cycleId: s.r.cycle.id }]);
    expect(ofType(s, "ask.budget_category")).toHaveLength(1);
    expect(s.r.heldReceipts ?? []).toEqual([]);
    expect(s.r.transactions).toEqual([]);
    expect(s.r.cycleCloses[0]!.corrections).toBeUndefined();
    const offered = buildOverview(s.r, AFTER, 1_000).anomalies[0]!.expense!.offeredCategoryIds;
    expect(offered).toContain(food(s.r).id);

    await book[c.by](s);
    await deadline(s);

    expect(s.r.transactions).toMatchObject([
      {
        cycleId: s.r.cycle.id,
        amountVnd: c.amountVnd,
        categoryId: food(s.r).id,
        transactionType: "unknown",
      },
    ]);
    expect(buildHistory(s.r, 1_000).weeks[0]).toMatchObject({
      weekIndex: 4,
      spentVnd: c.amountVnd,
      overLimitVnd: c.excessVnd,
      penaltyVnd: c.excessVnd,
    });
    expect(ofType(s, "txn.recorded")).toHaveLength(1);
    expect(ofType(s, "anomaly.resolved")).toHaveLength(1);
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual(
      c.excessVnd ? [expect.objectContaining({ weekIndex: 4, excessVnd: c.excessVnd })] : [],
    );
    const closed = s.r.cycleCloses[0]!;
    expect(closed.allocation).toEqual(original);
    expect(closed.corrections).toHaveLength(1);
    expect(effectiveAllocation(closed).totalVnd).toBe(base - c.reducedVnd);
    expect(parts(effectiveAllocation(closed))).toBe(base - c.reducedVnd);
    const actions = s.r.audit.map((a) => a.action);
    for (const action of ["anomaly_opened", "anomaly_resolved", "surplus_corrected"]) {
      expect(actions.filter((a) => a === action)).toHaveLength(1);
    }
  });
});

describe("where the late unknown purchase goes", () => {
  it.each(["answer", "deadline"] as const)(
    "the replaced cycle once the next one is current, booked by %s",
    async (by) => {
      const base = await untouchedSurplusVnd();
      const s = await setup();
      const oldId = s.r.cycle.id;
      await createNextCycleDrafter({
        store: s.store,
        now: () => new Date("2026-03-24T03:00:00Z"),
        newId: s.newId,
        publish: () => undefined,
      })({ userId: "u1" });
      await close(s);
      expect(promoteNextDraft(s.r, s.r.nextDraft!.cycle.id, "c2", AFTER)).toBe(true);
      s.r.cycle.state = "running";
      s.r.cycle.openedAt = AFTER.toISOString();

      await arrive(s, "late", 1_200_000);
      expect(s.r.anomalies).toMatchObject([{ cycleId: oldId, state: "open" }]);
      await book[by](s);

      expect(s.r.transactions).toMatchObject([{ cycleId: oldId, amountVnd: 1_200_000 }]);
      expect(s.r.limitAdjustments).toEqual([
        { categoryId: food(s.r).id, weekIndex: 1, deductionVnd: 200_000 },
      ]);
      expect(effectiveAllocation(s.r.cycleCloses[0]!).totalVnd).toBe(base - 1_200_000);
    },
  );

  it("a closing cycle counts it in the split of its close", async () => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    s.fail.type = "cycle.closing";
    await close(s);
    expect(s.r.cycle.state).toBe("closing");
    s.fail.type = "";
    await arrive(s, "late", 1_200_000);
    await book.answer(s);
    await close(s);
    expect(s.r.cycle.state).toBe("closed");
    expect(s.r.cycleCloses[0]!.allocation.totalVnd).toBe(base - 1_200_000);
    expect(s.r.cycleCloses[0]!.corrections).toBeUndefined();
    expect(s.r.penaltyDebts).toMatchObject([{ amountVnd: 200_000 }]);
    expect(ofType(s, "overspend.detected")).toHaveLength(1);
  });

  it("the ended cycle when it leaves running during the delivery", async () => {
    const s = await setup();
    const open = s.store.openAnomaly.bind(s.store);
    s.store.openAnomaly = async (...args) => {
      s.r.cycle.state = "closing";
      return open(...args);
    };
    await arrive(s, "late", 100_000);
    expect(s.r.anomalies).toMatchObject([{ state: "open", cycleId: s.r.cycle.id }]);
    expect(s.r.heldReceipts ?? []).toEqual([]);
    await book.answer(s);
    expect(s.r.transactions).toMatchObject([{ amountVnd: 100_000 }]);
  });

  it.each([
    { name: "a purchase after the last local day", at: "2026-03-29T17:30:00Z" },
    { name: "a purchase before the cycle opened", at: "2026-03-01T05:00:00Z" },
  ])("$name is only kept", async ({ at }) => {
    const s = await setup();
    await close(s);
    await arrive(s, "late", 1_200_000, at);
    expect(s.r.anomalies).toEqual([]);
    expect(s.r.transactions).toEqual([]);
    expect(s.r.heldReceipts).toHaveLength(1);
  });

  it("is kept and retried while its facts cannot be read", async () => {
    const s = await setup();
    await close(s);
    s.read.error = true;
    await expect(arrive(s, "late", 100_000)).rejects.toThrow("ingest down");
    expect(s.r.heldReceipts).toHaveLength(1);
    s.read.error = false;
    await s.app.onReceiptUnknown(unknown("late"));
    expect(s.r.anomalies).toHaveLength(1);
  });

  it("sends what a failed publish still owes, once", async () => {
    const s = await setup();
    await close(s);
    await arrive(s, "late", 1_200_000);
    s.fail.type = "overspend.detected";
    await answer(s, s.r.anomalies[0]!.id, food(s.r).id);
    expect(s.r.transactions).toHaveLength(1);
    s.fail.type = "";
    await s.app.runOwedEventRetry(AFTER);
    await s.app.runOwedEventRetry(AFTER);
    for (const type of ["overspend.detected", "txn.recorded", "anomaly.resolved"]) {
      expect(ofType(s, type)).toHaveLength(1);
    }
    expect(s.r.cycleCloses[0]!.corrections).toHaveLength(1);
  });
});
