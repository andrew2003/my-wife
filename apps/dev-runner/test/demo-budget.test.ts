import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, ListPenaltiesResponseSchema } from "@my-wife/contracts";
import { MemoryIngestStore } from "@my-wife/ingest";
import { InMemoryPenaltyStore } from "@my-wife/rules";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { seedDemoData } from "../src/demo-data";
import { buildDemoState, DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": DEMO_USER_ID };

describe("budget overview demo data through the dev runner", () => {
  const budget = new MemorySampleBudgetStore();
  const penalties = new InMemoryPenaltyStore();
  let runner: Runner;

  beforeAll(async () => {
    const menus = new MemoryWeeklyMenuStore();
    const seed = () =>
      seedDemoData({
        userId: DEMO_USER_ID,
        now: () => NOW,
        locale: "en",
        budget: { store: budget, menus },
        planStore: createMemoryPlanStore(),
        receipts: new MemoryIngestStore(),
        penalties,
      });
    await seed();
    await seed();
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus, now: () => NOW },
      rules: { penaltyStore: penalties },
    });
  });

  afterAll(async () => {
    await runner?.stop();
  });

  it("answers the overview with the five categories, eight rows and one unknown expense", async () => {
    const res = await fetch(`${runner.urls.budget}/budget/overview`, { headers });
    const body = BudgetOverviewResponseSchema.parse(await res.json());
    if (!body.ok) throw new Error("no overview");
    expect(body.data.categories.map((c) => c.category.shortCode)).toEqual([
      "AU",
      "DL",
      "NH",
      "AN",
      "GT",
    ]);
    expect(body.data.cycleTotalVnd).toBe(10_000_000);
    expect(body.data.transactions).toHaveLength(8);
    expect(body.data.cycleInVnd).toBe(10_000_000);
    // The receipt waiting for confirmation (MW-493) is a bare held row here: no expense.
    expect(body.data.anomalies.flatMap((a) => (a.expense ? [a.expense.amountVnd] : []))).toEqual([
      40_000,
    ]);
  });

  it("answers the penalties with one due entry of 50,000 VND, due on 30 November, and a paid one", async () => {
    const res = await fetch(`${runner.urls.rules}/penalties`, { headers });
    const body = ListPenaltiesResponseSchema.parse(await res.json());
    if (!body.ok) throw new Error("no penalties");
    expect(body.data.penalties.map((p) => [p.amountVnd, p.status, p.dueDate])).toEqual([
      // The end of 30 November in Asia/Ho_Chi_Minh.
      [50_000, "due", "2026-11-30T16:59:59.000Z"],
      // Week 19 - 25/10, paid on 01/11 (MW-489); due at the end of 2 November.
      [100_000, "paid", "2026-11-02T16:59:59.000Z"],
    ]);
  });

  it("describes the same categories in the demo state", () => {
    expect(buildDemoState(NOW).cycle.categories.map((c) => [c.shortCode, c.cycleLimitVnd])).toEqual(
      [
        ["AU", 3_200_000],
        ["DL", 1_200_000],
        ["NH", 2_400_000],
        ["AN", 1_600_000],
        ["GT", 1_600_000],
      ],
    );
  });

  it("serves the seeded penalty ledger from the dev runner entry point", () => {
    const main = readFileSync(join(__dirname, "../src/main.ts"), "utf8");
    expect(main).toMatch(/rules: \{\s+penaltyStore,/);
    expect(main).toMatch(/\.\.\.createBudgetReaders\(/);
    expect(main).toMatch(/\.\.\.createUserSettingsReaders\(/);
  });
});
