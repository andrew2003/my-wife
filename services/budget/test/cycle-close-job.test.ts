import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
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
import { effectiveWeeklyLimit, createWeekClosedHandler } from "../src/overspend";

/** Four weeks from Monday 2026-03-02; the last local day is Sunday 2026-03-29. */
const START = new Date("2026-03-02T03:00:00Z");
const DRAFT_AT = new Date("2026-03-24T03:00:00Z");
/** Monday 00:00 UTC after the last week: the instant `schedule` closes it. */
const BOUNDARY = new Date("2026-03-30T00:00:00Z");
const AFTER = new Date("2026-03-30T06:00:00Z");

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

interface Options {
  store?: SampleBudgetStore;
  settings?: Settings;
}

/** A running cycle of the sample budget and an app driven by a settable clock. */
async function setup(options: Options = {}) {
  const store = options.store ?? new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const fail = { type: "" };
  const publish = (e: EventEnvelope) => {
    if (e.type === fail.type) throw new Error("bus down");
    published.push(e);
  };
  const clock = { at: START };
  const readSettings = async () => options.settings ?? {};
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const start = () => createApp(config, { store, now: () => clock.at, publish, readSettings });
  return { store, newId, published, publish, fail, clock, readSettings, app: await start(), start };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Changes the stored record of the in-memory store in place. */
async function running(s: Setup, change: (r: SampleBudgetRecord) => void = () => undefined) {
  const record = (await s.store.find("u1"))!;
  record.cycle.state = "running";
  record.cycle.firstDay = "2026-03-02";
  record.cycle.weeks = 4;
  record.cycle.openedAt = START.toISOString();
  change(record);
  return record;
}

const food = (r: Pick<SampleBudgetRecord, "categories">) =>
  r.categories.find((c) => c.shortCode === "AN")!;

function spend(r: SampleBudgetRecord, categoryId: string, amountVnd: number, at: string) {
  r.transactions.push({
    id: `t-${r.transactions.length}`,
    cycleId: r.cycle.id,
    receiptId: `r-${r.transactions.length}`,
    bankTransactionRef: `ref-${r.transactions.length}`,
    bankAccountId: food(r).bankAccountId,
    direction: "out",
    amountVnd,
    occurredAt: at,
    memo: "lunch",
    counterparty: null,
    transactionType: "coded_unplanned",
    reconciliationResult: "unplanned",
    categoryId,
    announced: true,
  });
}

/** Spends the first week limit of food plus `excessVnd` in the last week. */
function overspendLastWeek(r: SampleBudgetRecord, excessVnd: number) {
  r.plan = undefined;
  const c = food(r);
  c.cycleLimitVnd = 4_000_000;
  spend(r, c.id, 1_000_000 + excessVnd, "2026-03-25T05:00:00Z");
}

const draft = (s: Setup) =>
  createNextCycleDrafter({
    store: s.store,
    now: () => DRAFT_AT,
    newId: s.newId,
    publish: () => undefined,
  })({ userId: "u1" });

const run = async (s: Setup, at: Date, app = s.app) => {
  s.clock.at = at;
  await app.runDueCycleCloses(at);
};

const ofType = (s: Setup, type: string) => s.published.filter((e) => e.type === type);

describe("when the cycle end has passed", () => {
  const cases: { zone: string; at: string; state: string }[] = [
    { zone: "Asia/Ho_Chi_Minh", at: "2026-03-29T17:00:00Z", state: "running" },
    { zone: "Asia/Ho_Chi_Minh", at: "2026-03-29T23:59:59Z", state: "running" },
    { zone: "Asia/Ho_Chi_Minh", at: "2026-03-30T00:00:00Z", state: "closed" },
    // West of UTC the local Sunday ends after Monday 00:00 UTC.
    { zone: "America/New_York", at: "2026-03-30T03:59:59Z", state: "running" },
    { zone: "America/New_York", at: "2026-03-30T04:00:00Z", state: "closed" },
  ];
  it.each(cases)("$zone at $at: $state", async ({ zone, at, state }) => {
    const s = await setup({ settings: { "calendar.time_zone": zone } });
    await running(s);
    await run(s, new Date(at));
    expect((await s.store.find("u1"))!.cycle.state).toBe(state);
  });

  it("closes every week, moves to closing, then closes, once", async () => {
    const s = await setup();
    await running(s);
    await run(s, AFTER);
    await run(s, AFTER);
    const record = (await s.store.find("u1"))!;
    expect(record.cycle).toMatchObject({ state: "closed", closedAt: AFTER.toISOString() });
    expect(record.closedWeeks.map((w) => w.weekIndex)).toEqual([1, 2, 3, 4]);
    expect(
      s.published.filter((e) => /^(cycle\.clos|surplus)/.test(e.type)).map((e) => e.type),
    ).toEqual(["cycle.closing", "surplus.allocated", "cycle.closed"]);
    expect(ofType(s, "cycle.closing")[0]).toMatchObject({
      id: `cycle-closing-${record.cycle.id}`,
      payload: { cycleId: record.cycle.id },
    });
    const actions = record.audit.map((a) => a.action);
    expect(actions.filter((a) => a === "cycle_closing")).toHaveLength(1);
    expect(actions.filter((a) => a === "cycle_closed")).toHaveLength(1);
  });

  it.each(["draft", "awaiting_funds"] as const)("leaves a %s cycle alone", async (state) => {
    const s = await setup();
    await running(s, (r) => (r.cycle.state = state));
    await run(s, AFTER);
    expect((await s.store.find("u1"))!.cycle.state).toBe(state);
    expect(s.published).toEqual([]);
  });
});

describe("last-week excess at the automatic close", () => {
  const cases: {
    name: string;
    percent?: number;
    next: "drafted" | "signed" | "none" | "without_category";
    deductedVnd: number;
    debtVnd: number;
  }[] = [
    { name: "drafted next cycle", next: "drafted", deductedVnd: 200_000, debtVnd: 0 },
    { name: "signed next cycle", next: "signed", deductedVnd: 200_000, debtVnd: 0 },
    { name: "user percent", percent: 50, next: "drafted", deductedVnd: 100_000, debtVnd: 0 },
    { name: "no next cycle", next: "none", deductedVnd: 0, debtVnd: 200_000 },
    { name: "category dropped", next: "without_category", deductedVnd: 0, debtVnd: 200_000 },
  ];
  it.each(cases)("$name", async (c) => {
    const s = await setup({
      settings: c.percent === undefined ? {} : { "penalty.overspend_percent": c.percent },
    });
    const record = await running(s, (r) => overspendLastWeek(r, 200_000));
    if (c.next !== "none") await draft(s);
    if (c.next === "signed") {
      record.signedContracts.push({ contractId: "k2", cycleId: record.nextDraft!.cycle.id });
    }
    if (c.next === "without_category") {
      record.nextDraft!.categories = record.nextDraft!.categories.filter(
        (x) => x.shortCode !== "AN",
      );
    }
    await run(s, AFTER);

    expect(record.cycle.state).toBe("closed");
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual([
      expect.objectContaining({ weekIndex: 4, excessVnd: 200_000 }),
    ]);
    const nextFood = record.nextDraft?.categories.find((x) => x.shortCode === "AN");
    expect(record.limitAdjustments).toEqual(
      c.deductedVnd
        ? [{ categoryId: nextFood!.id, weekIndex: 1, deductionVnd: c.deductedVnd }]
        : [],
    );
    if (nextFood) {
      expect(effectiveWeeklyLimit(1_000_000, nextFood.id, 1, record.limitAdjustments)).toBe(
        1_000_000 - c.deductedVnd,
      );
    }
    expect(record.penaltyDebts.reduce((sum, d) => sum + d.amountVnd, 0)).toBe(c.debtVnd);
    // The closed week reports the same penalty wherever the amount went.
    const penaltyVnd = c.deductedVnd + c.debtVnd;
    expect(buildOverLimitList(record)).toEqual([
      expect.objectContaining({
        weekIndex: 4,
        excessVnd: 200_000,
        deductionVnd: penaltyVnd,
        deductedFromWeekIndex: null,
        penaltyDebt: c.debtVnd > 0,
      }),
    ]);
    const history = buildHistory(record, 1_000);
    expect(history.weeks[0]).toMatchObject({ weekIndex: 4, overLimitVnd: 200_000, penaltyVnd });
    expect(history.cycles[0]).toMatchObject({ penaltyVnd });
  });

  it("settles a week that schedule had already closed", async () => {
    const s = await setup();
    const record = await running(s, (r) => overspendLastWeek(r, 200_000));
    await draft(s);
    await createWeekClosedHandler({
      store: s.store,
      now: () => BOUNDARY,
      publish: s.publish,
    })(event("week.closed", "w4", { weekId: "w4", firstDay: "2026-03-23", weekIndexInCycle: 4 }));
    await run(s, AFTER);
    expect(ofType(s, "overspend.detected")).toHaveLength(1);
    expect(record.limitAdjustments.map((a) => a.deductionVnd)).toEqual([200_000]);
    expect(buildHistory(record, 1_000).weeks[0]).toMatchObject({ penaltyVnd: 200_000 });
  });
});

describe("unknown expenses still waiting for a category", () => {
  const anomaly = (r: SampleBudgetRecord, occurredAt: string) =>
    r.anomalies.push({
      id: "a1",
      kind: "unknown_receipt",
      receiptId: "r-x",
      cycleId: r.cycle.id,
      questionId: "q1",
      expiresAt: "2026-03-31T00:00:00.000Z",
      receipt: {
        bankTransactionRef: "ref-x",
        bankAccountHint: "MAIN",
        direction: "out",
        amountVnd: 50_000,
        occurredAt,
        memo: "coffee",
        counterparty: null,
      },
      state: "open",
      resolvedCategoryId: null,
      transactionId: null,
      openedAnnounced: true,
      resolvedAnnounced: false,
    });

  it("keeps the cycle running until the expense of the cycle is settled", async () => {
    const s = await setup();
    const record = await running(s, (r) => anomaly(r, "2026-03-29T05:00:00Z"));
    await run(s, AFTER);
    expect(record.cycle.state).toBe("running");
    record.anomalies[0]!.state = "resolved";
    await run(s, AFTER);
    expect(record.cycle.state).toBe("closed");
  });

  it("does not close a closing cycle while any expense of it is open", async () => {
    const s = await setup();
    const record = await running(s, (r) => anomaly(r, "2026-03-30T02:00:00Z"));
    await run(s, AFTER);
    expect(record.cycle.state).toBe("closing");
    record.anomalies[0]!.state = "resolved";
    await run(s, AFTER);
    expect(record.cycle.state).toBe("closed");
  });
});

describe("overdue receivables of weeks closed late", () => {
  it("writes off in week 1 only what was overdue when week 1 ended", async () => {
    const s = await setup();
    const record = await running(s, (r) => {
      r.debts.push({
        id: "d1",
        kind: "receivable",
        person: "An",
        amountVnd: 90_000,
        settledVnd: 0,
        dueAt: "2026-03-09T00:00:00.000Z",
        openedAt: START.toISOString(),
        state: "open",
        fundingCategoryId: food(r).id,
        openedAnnounced: true,
      });
    });
    await run(s, AFTER);
    const written = record.transactions.find((t) => t.transactionType === "loan_out")!;
    // Due 9 March plus 7 prompt days: first overdue in week 3 (16 to 22 March).
    expect(written.occurredAt).toBe("2026-03-22T16:59:59.999Z");
  });
});

describe("safe on a failed publish and a restart", () => {
  it.each([
    { type: "overspend.detected", state: "running" },
    { type: "cycle.closing", state: "closing" },
    { type: "surplus.allocated", state: "closed" },
    { type: "cycle.closed", state: "closed" },
  ])("$type fails: the next run completes it once", async ({ type, state }) => {
    const s = await setup();
    const record = await running(s, (r) => overspendLastWeek(r, 200_000));
    await draft(s);
    s.fail.type = type;
    await run(s, AFTER);
    expect(record.cycle.state).toBe(state);
    s.fail.type = "";
    const restarted = await s.start();
    await run(s, AFTER, restarted);
    await run(s, AFTER, restarted);
    expect(record.cycle.state).toBe("closed");
    for (const t of ["overspend.detected", "cycle.closing", "surplus.allocated", "cycle.closed"]) {
      expect(ofType(s, t)).toHaveLength(1);
    }
    expect(record.limitAdjustments).toHaveLength(1);
    expect(record.audit.filter((a) => a.action === "last_week_excess_settled")).toHaveLength(1);
  });

  it("runs over the persistent store", async () => {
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
        const record = read(id);
        const result = await change(record);
        if (record) rows.set(id, JSON.stringify(record));
        return result;
      },
      deferWeekClose: async () => undefined,
      listDeferredWeekCloses: async () => [],
      removeDeferredWeekClose: async () => undefined,
    } as unknown as LedgerRepository;
    const s = await setup({ store: createPersistentBudgetStore(repository) });
    const record = read("u1")!;
    Object.assign(record.cycle, { state: "running", firstDay: "2026-03-02", weeks: 4 });
    record.cycle.openedAt = START.toISOString();
    overspendLastWeek(record, 200_000);
    rows.set("u1", JSON.stringify(record));
    await draft(s);
    await run(s, AFTER);
    await run(s, AFTER);
    expect(read("u1")!.cycle.state).toBe("closed");
    expect(read("u1")!.limitAdjustments).toHaveLength(1);
    expect(ofType(s, "cycle.closed")).toHaveLength(1);
  });
});
