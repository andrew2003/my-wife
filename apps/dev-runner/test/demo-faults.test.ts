import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import {
  ContractStatusResponseSchema,
  ListFaultsResponseSchema,
  RewardsResponseSchema,
  WeeklyPenaltiesResponseSchema,
} from "@my-wife/contracts";
import { MemoryIngestStore } from "@my-wife/ingest";
import {
  createBudgetReaders,
  InMemoryContractStore,
  InMemoryCycleContractStore,
  InMemoryFaultStore,
  InMemoryPenaltyDebtStore,
  InMemoryPenaltyStore,
  InMemoryRewardStore,
  InMemoryWeeklyPenaltyStore,
} from "@my-wife/rules";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { seedDemoData } from "../src/demo-data";
import {
  DEMO_FAULT_SETTINGS,
  DEMO_PAID_PENALTY_RECEIPT_ID,
  demoRewardSettings,
} from "../src/demo-faults";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh, the clock of the canvas. */
const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");
const headers = { "x-user-id": DEMO_USER_ID };
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

async function seeded() {
  const budget = new MemorySampleBudgetStore();
  const stores = {
    faults: new InMemoryFaultStore(),
    penalties: new InMemoryPenaltyStore(),
    weeklyPenalties: new InMemoryWeeklyPenaltyStore(),
    penaltyDebts: new InMemoryPenaltyDebtStore(),
    rewards: new InMemoryRewardStore(),
    contracts: new InMemoryContractStore(),
    cycleContracts: new InMemoryCycleContractStore(),
  };
  const receipts = new MemoryIngestStore();
  const deps = {
    userId: DEMO_USER_ID,
    now: () => CANVAS_NOW,
    locale: "en" as const,
    budget: { store: budget, menus: new MemoryWeeklyMenuStore() },
    planStore: createMemoryPlanStore(),
    receipts,
    ...stores,
  };
  await seedDemoData(deps);
  return { budget, stores, receipts, deps };
}

async function rulesRunner(s: Awaited<ReturnType<typeof seeded>>) {
  const categoryId = (await s.budget.find(DEMO_USER_ID))!.categories.find(
    (c) => c.shortCode === "GT",
  )!.id;
  runner = await startAll(config, {
    ephemeralPorts: true,
    budget: { store: s.budget, weeklyMenuStore: s.deps.budget.menus },
    schedule: { planStore: s.deps.planStore },
    ingest: { store: s.receipts },
    rules: {
      faultStore: s.stores.faults,
      penaltyStore: s.stores.penalties,
      weeklyPenaltyStore: s.stores.weeklyPenalties,
      penaltyDebtStore: s.stores.penaltyDebts,
      rewardStore: s.stores.rewards,
      contractStore: s.stores.contracts,
      cycleContractStore: s.stores.cycleContracts,
      now: () => CANVAS_NOW,
      readCategoryNames: createBudgetReaders({ budgetUrl: () => runner!.urls.budget })
        .readCategoryNames,
      readWeekCalendar: async () => ({ timeZone: "Asia/Ho_Chi_Minh", weekStartDay: "monday" }),
      readWeeklyPenaltySettings: async () => ({
        thresholds: DEMO_FAULT_SETTINGS["fault.thresholds"],
        weeklyCapVnd: DEMO_FAULT_SETTINGS["penalty.weekly_cap_vnd"],
      }),
      readRewardSettings: async () => demoRewardSettings(categoryId),
    },
  });
  return { categoryId };
}

async function read(path: string) {
  const res = await fetch(`${runner!.urls.rules}${path}`, { headers });
  expect(res.status).toBe(200);
  return res.json();
}

describe("demo faults of the faults and penalties tab (MW-489)", () => {
  it("holds 14 faults, 11 of them closed, one fault per violation", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const list = await read("/faults?limit=50");
    expect(ListFaultsResponseSchema.safeParse(list).success).toBe(true);
    const faults = list.data.faults as {
      type: string;
      status: string;
      weekFirstDay: string;
      signalRef: string;
    }[];
    expect(faults).toHaveLength(14);
    expect(faults.filter((f) => f.status === "final")).toHaveLength(11);
    expect(new Set(faults.map((f) => f.signalRef)).size).toBe(14);
    const summary = await read("/faults/summary");
    expect(summary.data.counts).toEqual({
      pending_reason: 1,
      recorded: 1,
      under_review: 1,
      final: 11,
    });
    expect(summary.data.total).toBe(14);
    expect(summary.data.weekUnderReviewCount).toBe(1);
    expect(summary.data.weekFirstDay).toBe("2026-11-23");
    expect(summary.data.scaleMax).toBe(10);
    // A recorded fault counts at once; under review and awaiting faults do not (ADR 0112).
    expect(summary.data.weekCountedPoints).toBe(1);
  });

  it("gives week 19 - 25/10 four tab-away and two late-sleep faults of one point each", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const week = await read("/faults?week=2026-10-19&limit=50");
    const faults = week.data.faults as { type: string; points: number; outcome: string }[];
    const count = (type: string) => faults.filter((f) => f.type === type).length;
    expect([faults.length, count("tab_away"), count("bedtime_missed")]).toEqual([6, 4, 2]);
    expect(faults.every((f) => f.points === 1 && f.outcome === "kept")).toBe(true);
  });

  it("shows the three open states of the running week with their reasons and evidence", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const week = await read("/faults?week=2026-11-23&limit=50");
    const faults = week.data.faults as Record<string, unknown>[];
    expect(
      faults.map((f) => [
        f.type,
        f.status,
        f.points,
        f.silentPoints,
        f.reasonText,
        f.evidenceCount,
        (f.block as { spanSeconds: number }).spanSeconds,
      ]),
    ).toEqual([
      ["tab_away", "pending_reason", 0, 1, null, 0, 360],
      [
        "no_face",
        "under_review",
        0,
        2,
        "I went next door to fetch documents my boss asked for",
        1,
        540,
      ],
      ["late_start", "recorded", 1, 2, "I overslept", 0, 720],
    ]);
  });

  it("keeps one point in week 28/09 - 04/10 as one kept fault (B-91)", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const week = await read("/faults?week=2026-09-28&limit=50");
    expect(week.data.faults).toHaveLength(1);
    expect(week.data.faults[0]).toMatchObject({
      status: "final",
      outcome: "kept",
      points: 1,
      weekFirstDay: "2026-09-28",
    });
    const weeks = (await read("/penalties/weeks")).data.weeks as Record<string, unknown>[];
    const row = weeks.find((w) => w.firstDay === "2026-09-28")!;
    expect(row.points).toBe(1);
    const stored = (await s.stores.weeklyPenalties.list(DEMO_USER_ID)).find(
      (w) => w.firstDay === "2026-09-28",
    )!;
    expect(stored.faultIds).toEqual([week.data.faults[0].id]);
  });

  it("keeps the system fault of week 12 - 18/10 at no penalty", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const week = await read("/faults?week=2026-10-12&limit=50");
    expect(week.data.faults).toHaveLength(1);
    expect(week.data.faults[0]).toMatchObject({
      type: "heartbeat_lost",
      status: "final",
      outcome: "waived_system",
    });
  });
});

describe("demo weekly penalties, contract and reward of the tab (MW-489)", () => {
  it("lists the weeks newest first with their tier, deduction, code and receipt", async () => {
    const s = await seeded();
    const { categoryId } = await rulesRunner(s);
    const body = await read("/penalties/weeks");
    expect(WeeklyPenaltiesResponseSchema.safeParse(body).success).toBe(true);
    const budget = (await s.budget.find(DEMO_USER_ID))!;
    const idOf = (code: string) => budget.categories.find((c) => c.shortCode === code)!.id;
    const nameOf = (code: string) => budget.categories.find((c) => c.shortCode === code)!.name;
    expect(categoryId).toBe(idOf("GT"));
    const rows = body.data.weeks.map((w: Record<string, unknown>) => [
      w.firstDay,
      w.points,
      w.tierPoints,
      w.waivedCount,
      w.issuedVnd,
      w.status,
      w.transferCode,
      w.dueDate === null ? null : String(w.dueDate).slice(0, 10),
      w.deductions,
      w.paidAt === null ? null : String(w.paidAt).slice(0, 10),
      w.matchedReceiptId,
    ]);
    expect(rows).toEqual([
      [
        "2026-11-02",
        4,
        3,
        0,
        50_000,
        "due",
        "MW-PH-C3W3-GT",
        "2026-11-30",
        [{ categoryId: idOf("GT"), categoryName: nameOf("GT"), amountVnd: 50_000 }],
        null,
        null,
      ],
      [
        "2026-10-19",
        6,
        6,
        0,
        100_000,
        "paid",
        "MW-PH-C3W1-AN",
        "2026-11-02",
        [{ categoryId: idOf("AN"), categoryName: nameOf("AN"), amountVnd: 100_000 }],
        "2026-11-01",
        DEMO_PAID_PENALTY_RECEIPT_ID,
      ],
      ["2026-10-12", 0, null, 1, 0, "none", null, null, [], null, null],
      ["2026-09-28", 1, null, 0, 0, "none", null, null, [], null, null],
    ]);
    expect(body.data.paidTotalVnd).toBe(100_000);
  });

  it("keeps one unpaid penalty of 50.000 due 30/11 and a matched made-up receipt", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const due = (await read("/penalties")).data.penalties.filter(
      (p: { status: string }) => p.status === "due",
    );
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ amountVnd: 50_000, weekFirstDay: "2026-11-02" });
    const receipt = await s.receipts.findById(DEMO_PAID_PENALTY_RECEIPT_ID);
    expect(receipt?.fields).toMatchObject({
      direction: "in",
      amountVnd: 100_000,
      memo: "MW-PH-C3W1-AN",
      bankAccountHint: "0103",
    });
  });

  it("serves the commitment signed on 16/11 with its tiers, cap and unlock date", async () => {
    const s = await seeded();
    await rulesRunner(s);
    const body = await read("/contracts/status");
    expect(ContractStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data).toMatchObject({
      state: "signed",
      signedAt: expect.stringMatching(/^2026-11-16T/),
      thresholds: [
        { points: 3, amountVnd: 50_000 },
        { points: 6, amountVnd: 100_000 },
        { points: 10, amountVnd: 200_000 },
      ],
      weeklyCapVnd: 200_000,
      penaltySavingsUnlock: { kind: "maturity_date", value: "2027-03-31" },
    });
    const budget = (await s.budget.find(DEMO_USER_ID))!;
    expect(body.data.cycleId).toBe(budget.cycle.id);
  });

  it("shows one reward unlocked on 22/11 with the 14-day milestone", async () => {
    const s = await seeded();
    const { categoryId } = await rulesRunner(s);
    const body = await read("/rewards");
    expect(RewardsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data).toMatchObject({ nextUnlockDays: 14, amountVnd: 200_000, categoryId });
    expect(body.data.unlocked).toHaveLength(1);
    expect(body.data.unlocked[0]).toMatchObject({
      amountVnd: 200_000,
      streakDays: 14,
      categoryId,
    });
    expect(String(body.data.unlocked[0].unlockedAt)).toMatch(/^2026-11-22T/);
  });

  it("is idempotent: a second seed changes nothing", async () => {
    const s = await seeded();
    const count = async () => [
      (await s.stores.faults.list(DEMO_USER_ID)).length,
      (await s.stores.penalties.list(DEMO_USER_ID)).length,
      (await s.stores.weeklyPenalties.list(DEMO_USER_ID)).length,
      (await s.stores.penaltyDebts.list(DEMO_USER_ID)).length,
      (await s.stores.rewards.list(DEMO_USER_ID)).length,
    ];
    const before = await count();
    await seedDemoData(s.deps);
    expect(await count()).toEqual(before);
    expect(before).toEqual([14, 2, 4, 2, 3]);
  });
});
