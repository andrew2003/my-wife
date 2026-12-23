import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  BudgetHistoryCyclesResponseSchema,
  BudgetHistoryExportResponseSchema,
  BudgetHistoryWeeksResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionHandler } from "../src/transactions";
import { createWeekClosedHandler } from "../src/overspend";
import { buildHistory, paginate } from "../src/history";

const NOW = new Date("2026-03-05T10:00:00Z");
const CLOSE = new Date("2026-03-30T00:00:01Z");
const FIRST_DAY = "2026-03-02";
const headers = { "x-user-id": "u1" };
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

async function seeded() {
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
  // Only two variable categories carry a limit, so the expected totals are easy to read.
  const gt = record.categories.find((c) => c.shortCode === "GT")!;
  const other = record.categories.find((c) => c.id !== gt.id && c.kind === "variable")!;
  for (const c of record.categories) c.cycleLimitVnd = 0;
  gt.cycleLimitVnd = 400_000; // weekly 100,000
  other.cycleLimitVnd = 400_000; // weekly 100,000
  const spend = createTransactionHandler({
    store,
    now: () => NOW,
    newId,
    publish: () => undefined,
  });
  let r = 0;
  const book = async (memo: string, amount: number, at: string) => {
    r += 1;
    await spend({
      id: `ev-${r}`,
      type: "receipt.parsed",
      occurredAt: at,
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
        memo,
        occurredAt: at,
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  };
  const handle = createWeekClosedHandler({
    store,
    now: () => CLOSE,
    publish: () => undefined,
    readSettings: async () => ({}),
  });
  const close = (index: number, firstDay: string) =>
    handle({
      id: `wc-${index}`,
      type: "week.closed",
      occurredAt: CLOSE.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: index },
    } as unknown as EventEnvelope);
  return { store, record, gt, other, book, close };
}

/** Week 1: GT 150,000 (50,000 over). Week 2: GT 30,000 against 50,000 left. Week 3 stays open. */
async function history() {
  const s = await seeded();
  await s.book("GT", 150_000, "2026-03-03T10:00:00Z");
  await s.close(1, "2026-03-02");
  await s.book("GT", 30_000, "2026-03-10T10:00:00Z");
  await s.book(s.other.shortCode, 20_000, "2026-03-11T10:00:00Z");
  await s.close(2, "2026-03-09");
  // A cycle has a summary once it is closed (a running one only lists its closed weeks).
  s.record.cycle.state = "closed";
  return s;
}

describe("criterion 1: summary per closed week", () => {
  it("returns planned, spent, over-limit and penalties, newest week first", async () => {
    const s = await history();
    const { weeks } = buildHistory(s.store.get("u1")!, 1000);
    expect(weeks.map((w) => w.weekIndex)).toEqual([2, 1]);
    expect(weeks).toEqual([
      expect.objectContaining({
        weekIndex: 2,
        firstDay: "2026-03-09",
        plannedVnd: 200_000, // the original limits, not reduced by the 50,000 deduction
        spentVnd: 50_000,
        overLimitVnd: 0,
        penaltyVnd: 0,
      }),
      expect.objectContaining({
        weekIndex: 1,
        firstDay: "2026-03-02",
        plannedVnd: 200_000,
        spentVnd: 150_000,
        overLimitVnd: 50_000,
        penaltyVnd: 50_000,
      }),
    ]);
  });

  it("a week that is not closed has no summary", async () => {
    const s = await seeded();
    expect(buildHistory(s.store.get("u1")!, 1000).weeks).toEqual([]);
  });
});

describe("criterion 1: summary per cycle", () => {
  it("adds up the closed weeks of the cycle", async () => {
    const s = await history();
    const { cycles } = buildHistory(s.store.get("u1")!, 1000);
    expect(cycles).toEqual([
      {
        cycleId: s.record.cycle.id,
        sequence: s.record.cycle.sequence,
        firstDay: FIRST_DAY,
        lastDay: "2026-03-29",
        state: "closed",
        trial: true,
        weeksClosed: 2,
        cleanWeeks: 2,
        weeks: 4,
        plannedVnd: 400_000,
        spentVnd: 200_000,
        overLimitVnd: 50_000,
        penaltyVnd: 50_000,
        faultPoints: 0,
        faultPenaltyVnd: 0,
        categories: [
          expect.objectContaining({ name: s.other.name, limitVnd: 200_000, spentVnd: 20_000 }),
          expect.objectContaining({ name: s.gt.name, limitVnd: 200_000, spentVnd: 180_000 }),
        ],
      },
    ]);
  });

  it("lists no cycle while it is still running, only its closed weeks", async () => {
    const s = await history();
    s.record.cycle.state = "running";
    const result = buildHistory(s.store.get("u1")!, 1000);
    expect(result.cycles).toEqual([]);
    expect(result.weeks).toHaveLength(2);
  });

  it("is empty before any week closed", async () => {
    const s = await seeded();
    expect(buildHistory(s.store.get("u1")!, 1000).cycles).toEqual([]);
  });
});

describe("MW-660: a closed cycle shows the limits before over-limit deductions", () => {
  // Weekly limit of GT and of the other category: 100,000 each.
  it.each([
    { name: "deduction below the weekly limit", spentWeek1: 150_000, deductionVnd: 50_000 },
    { name: "deduction of the whole weekly limit", spentWeek1: 200_000, deductionVnd: 100_000 },
    { name: "deduction above the weekly limit", spentWeek1: 350_000, deductionVnd: 250_000 },
  ])("$name", async ({ spentWeek1, deductionVnd }) => {
    const s = await seeded();
    await s.book("GT", spentWeek1, "2026-03-03T10:00:00Z");
    await s.close(1, "2026-03-02");
    await s.close(2, "2026-03-09");
    s.record.cycle.state = "closed";
    const record = s.store.get("u1")!;
    expect(record.limitAdjustments).toEqual([{ categoryId: s.gt.id, weekIndex: 2, deductionVnd }]);

    const { weeks, cycles } = buildHistory(record, 1000);

    expect(cycles[0]).toMatchObject({
      plannedVnd: 400_000,
      spentVnd: spentWeek1,
      penaltyVnd: deductionVnd,
    });
    expect(cycles[0]!.categories.find((c) => c.categoryId === s.gt.id)!.limitVnd).toBe(200_000);
    expect(weeks[0]).toMatchObject({ weekIndex: 2, plannedVnd: 200_000 });
    expect(weeks[0]!.categories.find((c) => c.categoryId === s.gt.id)!.limitVnd).toBe(100_000);
  });

  it("ignores a deduction carried into the first week from the cycle before", async () => {
    const s = await history();
    const record = s.store.get("u1")!;
    record.limitAdjustments.push({ categoryId: s.gt.id, weekIndex: 1, deductionVnd: 40_000 });

    const { weeks, cycles } = buildHistory(record, 1000);

    expect(weeks[1]).toMatchObject({ weekIndex: 1, plannedVnd: 200_000 });
    expect(cycles[0]!.plannedVnd).toBe(400_000);
  });

  it.each(["cycles", "export"])("/budget/history/%s answers the original limits", async (kind) => {
    const s = await history();
    const a = await createApp(config, { store: s.store, now: () => CLOSE });
    const res = await a.inject({ method: "GET", url: `/budget/history/${kind}`, headers });
    const { data } = res.json();
    const cycle = kind === "export" ? data.cycles[0] : data.items[0];
    expect(cycle).toMatchObject({
      plannedVnd: 400_000,
      spentVnd: 200_000,
      overLimitVnd: 50_000,
      penaltyVnd: 50_000,
    });
  });
});

describe("closed week facts from rules", () => {
  const facts = (trialWeeks?: number) => ({
    weekFaults: new Map([
      ["2026-03-02", { points: 6, penaltyVnd: 100_000 }],
      ["2026-03-09", { points: 1, penaltyVnd: 0 }],
    ]),
    trialWeeks,
  });

  it("gives the sequence, fault points, fault penalty and categories of a week", async () => {
    const s = await history();
    const { weeks } = buildHistory(s.store.get("u1")!, 1000, undefined, facts());
    expect(weeks[1]).toMatchObject({
      weekIndex: 1,
      cycleSequence: s.record.cycle.sequence,
      faultPoints: 6,
      faultPenaltyVnd: 100_000,
      penaltyVnd: 50_000, // the over-limit deduction stays a separate field
    });
    expect(weeks[1]!.categories).toEqual([
      expect.objectContaining({ name: s.other.name, limitVnd: 100_000, spentVnd: 0 }),
      expect.objectContaining({
        name: s.gt.name,
        priority: s.gt.priority,
        limitVnd: 100_000,
        spentVnd: 150_000,
      }),
    ]);
    expect(weeks[0]).toMatchObject({ faultPoints: 1, faultPenaltyVnd: 0 });
  });

  it("counts clean weeks and sums the cycle's points and penalty", async () => {
    const s = await history();
    const [cycle] = buildHistory(s.store.get("u1")!, 1000, undefined, facts()).cycles;
    expect(cycle).toMatchObject({ cleanWeeks: 0, faultPoints: 7, faultPenaltyVnd: 100_000 });
    const [clean] = buildHistory(s.store.get("u1")!, 1000).cycles;
    expect(clean).toMatchObject({ cleanWeeks: 2, faultPoints: 0, faultPenaltyVnd: 0 });
  });

  it.each([
    { name: "inside the trial weeks", trialWeeks: 4, expected: true },
    { name: "after the trial weeks", trialWeeks: 0, expected: false },
  ])("trial mode: $name", async ({ trialWeeks, expected }) => {
    const s = await history();
    const [cycle] = buildHistory(s.store.get("u1")!, 1000, undefined, facts(trialWeeks)).cycles;
    expect(cycle!.trial).toBe(expected);
  });

  it("only the cycles starting within the trial weeks of the first cycle are trial", async () => {
    const s = await history();
    const record = s.store.get("u1")!;
    const past = {
      cycle: {
        ...record.cycle,
        id: "c-old",
        sequence: 1,
        state: "closed" as const,
        firstDay: "2026-02-02",
      },
      categories: record.categories,
      plannedItems: [],
      publishedPlanWeeks: [],
    };
    record.pastCycles = [past as never];
    record.closedWeeks.push({ cycleId: "c-old", weekIndex: 1 });
    const { cycles } = buildHistory(record, 1000, undefined, { trialWeeks: 4 });
    expect(cycles.map((c) => [c.sequence, c.trial])).toEqual([
      [record.cycle.sequence, false],
      [1, true],
    ]);
  });
});

describe("pagination (pure)", () => {
  const items = [1, 2, 3, 4, 5];
  it.each([
    { name: "first page", page: 1, size: 2, expected: [1, 2] },
    { name: "last partial page", page: 3, size: 2, expected: [5] },
    { name: "beyond the end", page: 4, size: 2, expected: [] },
    { name: "one big page", page: 1, size: 10, expected: items },
  ])("$name", ({ page, size, expected }) => {
    expect(paginate(items, page, size)).toEqual({
      items: expected,
      page,
      pageSize: size,
      total: 5,
    });
  });
});

describe("history routes", () => {
  async function app(withHistory = true) {
    const s = withHistory ? await history() : await seeded();
    return { s, app: await createApp(config, { store: s.store, now: () => CLOSE }) };
  }

  it("requires the gateway user id and a cycle", async () => {
    const { app: a } = await app();
    expect((await a.inject({ method: "GET", url: "/budget/history/weeks" })).statusCode).toBe(401);
    const empty = await createApp(config, { store: new MemorySampleBudgetStore() });
    const res = await empty.inject({ method: "GET", url: "/budget/history/weeks", headers });
    expect(res.statusCode).toBe(404);
  });

  it("pages the weeks", async () => {
    const { app: a } = await app();
    const res = await a.inject({
      method: "GET",
      url: "/budget/history/weeks?page=2&pageSize=1",
      headers,
    });
    const body = res.json();
    expect(body.data).toMatchObject({ page: 2, pageSize: 1, total: 2 });
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({ weekIndex: 1, overLimitVnd: 50_000 });
  });

  it("pages the cycles", async () => {
    const { app: a } = await app();
    const res = await a.inject({ method: "GET", url: "/budget/history/cycles", headers });
    expect(res.json().data).toMatchObject({ page: 1, total: 1 });
    expect(res.json().data.items[0]).toMatchObject({ spentVnd: 200_000, penaltyVnd: 50_000 });
  });

  it.each(["page=0", "pageSize=0", "pageSize=1000", "page=x"])("rejects %s", async (q) => {
    const { app: a } = await app();
    const res = await a.inject({ method: "GET", url: `/budget/history/weeks?${q}`, headers });
    expect(res.statusCode).toBe(400);
  });
});

describe("criterion 2: data for the Google Sheets export (read by sync, MW-255)", () => {
  it("returns every week and cycle without paging", async () => {
    const s = await history();
    const a = await createApp(config, { store: s.store, now: () => CLOSE });
    const res = await a.inject({ method: "GET", url: "/budget/history/export", headers });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.weeks).toHaveLength(2);
    expect(data.cycles).toHaveLength(1);
    expect(data.cycles[0].spentVnd).toBe(200_000);
  });
});

describe("history routes: contract and the facts of rules", () => {
  const weekFaults = async () => [
    { firstDay: "2026-03-02", points: 6, penaltyVnd: 100_000 },
    { firstDay: "2026-03-09", points: 0, penaltyVnd: 0 },
  ];
  const get = async (url: string, readWeekFaults: unknown = weekFaults) => {
    const s = await history();
    const a = await createApp(config, {
      store: s.store,
      now: () => CLOSE,
      readWeekFaults: readWeekFaults as never,
    });
    return a.inject({ method: "GET", url, headers });
  };

  it.each([
    ["/budget/history/weeks", BudgetHistoryWeeksResponseSchema],
    ["/budget/history/cycles", BudgetHistoryCyclesResponseSchema],
    ["/budget/history/export", BudgetHistoryExportResponseSchema],
  ] as const)("%s answers in the contract schema", async (url, schema) => {
    const res = await get(url);
    expect(res.statusCode).toBe(200);
    expect(schema.safeParse(res.json()).success).toBe(true);
  });

  it("carries the fault points and the fault penalty of rules", async () => {
    const res = await get("/budget/history/weeks");
    expect(res.json().data.items).toEqual([
      expect.objectContaining({ weekIndex: 2, faultPoints: 0, faultPenaltyVnd: 0 }),
      expect.objectContaining({ weekIndex: 1, faultPoints: 6, faultPenaltyVnd: 100_000 }),
    ]);
    const cycles = await get("/budget/history/cycles");
    expect(cycles.json().data.items[0]).toMatchObject({
      cleanWeeks: 1,
      faultPoints: 6,
      faultPenaltyVnd: 100_000,
    });
  });

  it("answers 502 when rules cannot be read, never a zero", async () => {
    const res = await get("/budget/history/weeks", async () => {
      throw new Error("down");
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("source_unavailable");
  });
});
