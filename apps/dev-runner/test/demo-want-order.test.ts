import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema } from "@my-wife/contracts";
import { createMemoryStore } from "@my-wife/identity";
import { MemoryIngestStore } from "@my-wife/ingest";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { seedDemoData } from "../src/demo-data";
import { seedDemoWantDeductionOrder } from "../src/demo-want-order";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": DEMO_USER_ID };

describe("demo want deduction order (MW-498)", () => {
  const budget = new MemorySampleBudgetStore();
  const identity = createMemoryStore();
  let runner: Runner;

  beforeAll(async () => {
    const menus = new MemoryWeeklyMenuStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => NOW,
      locale: "en",
      budget: { store: budget, menus },
      planStore: createMemoryPlanStore(),
      receipts: new MemoryIngestStore(),
    });
    await seedDemoWantDeductionOrder({
      settings: identity,
      budget,
      userId: DEMO_USER_ID,
      now: NOW,
    });
    // A repeat changes nothing.
    await seedDemoWantDeductionOrder({
      settings: identity,
      budget,
      userId: DEMO_USER_ID,
      now: NOW,
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus, now: () => NOW },
    });
  });

  afterAll(async () => {
    await runner?.stop();
  });

  it("lists Eating out and coffee first and Entertainment second, ids the overview resolves", async () => {
    const overrides = await identity.getSettingOverrides(DEMO_USER_ID);
    const order = overrides["penalty.want_deduction_order"] as string[];
    expect(order).toHaveLength(2);
    const res = await fetch(`${runner.urls.budget}/budget/overview`, { headers });
    const body = BudgetOverviewResponseSchema.parse(await res.json());
    if (!body.ok) throw new Error("no overview");
    const code = (id: string) =>
      body.data.categories.find((c) => c.category.id === id)?.category.shortCode;
    expect(order.map(code)).toEqual(["AN", "GT"]);
  });

  it("writes one audit entry only once", async () => {
    const audit = await identity.listSettingAudit(DEMO_USER_ID);
    expect(audit.filter((e) => e.key === "penalty.want_deduction_order")).toHaveLength(1);
  });
});
