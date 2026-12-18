import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { InMemoryWeeklyPenaltyStore } from "@my-wife/rules";
import { createMemoryStore } from "@my-wife/identity";
import { MemoryIngestStore } from "@my-wife/ingest";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { seedDemoData, DEMO_RECEIPT_ID } from "../src/demo-data";
import { DEMO_USER_ID, createDemoWorld, resetDemoState } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-11-27T01:00:00.000Z");
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("demo user", () => {
  it("is an admin so the admin screens answer 200 after /demo-login", async () => {
    const store = createMemoryStore();
    await resetDemoState({ store, world: createDemoWorld(), now: NOW });
    expect((await store.findUserById(DEMO_USER_ID))?.role).toBe("admin");
  });
});

describe("demo data", () => {
  it("answers the read routes the all-screens test opens with 200", async () => {
    const budget = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    const plan = createMemoryPlanStore();
    const receipts = new MemoryIngestStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => NOW,
      locale: "vi",
      budget: { store: budget, menus },
      planStore: plan,
      receipts,
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus },
      schedule: { planStore: plan },
      ingest: { store: receipts },
    });
    const headers = { "x-user-id": DEMO_USER_ID };
    for (const url of [
      `${runner.urls.schedule}/weeks/current`,
      `${runner.urls.budget}/budget/weekly-menu?weekIndex=1`,
      `${runner.urls.ingest}/receipts/${DEMO_RECEIPT_ID}`,
    ]) {
      const res = await fetch(url, { headers });
      expect([url, res.status]).toEqual([url, 200]);
    }
  });
});

describe("demo history (#1163)", () => {
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  it("budget reads the fault points and penalties of the seeded weeks from rules", async () => {
    const budget = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    const plan = createMemoryPlanStore();
    const receipts = new MemoryIngestStore();
    const weeklyPenaltyStore = new InMemoryWeeklyPenaltyStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => CANVAS_NOW,
      locale: "en",
      budget: { store: budget, menus },
      planStore: plan,
      receipts,
      weeklyPenalties: weeklyPenaltyStore,
    });
    expect(
      (await weeklyPenaltyStore.list(DEMO_USER_ID)).map((w) => [w.firstDay, w.points, w.issuedVnd]),
    ).toEqual([
      ["2026-09-28", 1, 0],
      // Week 12 - 18/10: its one fault was waived by the system (MW-489).
      ["2026-10-12", 0, 0],
      ["2026-10-19", 6, 100_000],
      ["2026-11-02", 4, 50_000],
    ]);
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus },
      schedule: { planStore: plan },
      ingest: { store: receipts },
      rules: { weeklyPenaltyStore },
    });
    const res = await fetch(`${runner.urls.budget}/budget/history/cycles`, {
      headers: { "x-user-id": DEMO_USER_ID },
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: { items: { sequence: number; faultPenaltyVnd: number; cleanWeeks: number }[] };
    };
    expect(data.items.map((c) => [c.sequence, c.faultPenaltyVnd, c.cleanWeeks])).toEqual([
      [3, 150_000, 2],
      [2, 0, 3],
      [1, 0, 4],
    ]);
  });
});
