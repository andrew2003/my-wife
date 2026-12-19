import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { DEMO_TEMPLATE_RECEIPT_ID } from "@my-wife/budget";
import { BudgetOverviewResponseSchema } from "@my-wife/contracts";
import { MemoryIngestStore } from "@my-wife/ingest";
import { createMemoryPlanStore } from "@my-wife/schedule";
import { seedDemoData } from "../src/demo-data";
import { submitDemoBalanceSnapshots } from "../src/demo-unusual";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh, the clock of the canvas. */
const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("demo unusual transactions (MW-493)", () => {
  it("shows the three anomalies of the canvas, in order, through the running services", async () => {
    const budget = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    const receipts = new MemoryIngestStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => CANVAS_NOW,
      locale: "en",
      budget: { store: budget, menus },
      planStore: createMemoryPlanStore(),
      receipts,
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus, now: () => CANVAS_NOW },
      schedule: { planStore: createMemoryPlanStore() },
      ingest: { store: receipts },
    });
    await submitDemoBalanceSnapshots({
      budgetUrl: runner.urls.budget,
      userId: DEMO_USER_ID,
      record: (await budget.find(DEMO_USER_ID))!,
      now: CANVAS_NOW,
    });
    const res = await fetch(`${runner.urls.budget}/budget/overview`, {
      headers: { "x-user-id": DEMO_USER_ID },
    });
    const parsed = BudgetOverviewResponseSchema.parse(await res.json());
    if (!parsed.ok) throw new Error("expected ok");
    const { anomalies } = parsed.data;
    expect(anomalies.map((a) => a.kind)).toEqual([
      "unknown_receipt",
      "needs_confirmation",
      "missing_receipt",
    ]);
    expect(anomalies[1]!.receipt).toMatchObject({
      amountVnd: 120_000,
      memo: "Coffee with a friend",
      occurredAt: "2026-11-26T08:02:00.000Z",
      shortCode: "AN",
    });
    expect(anomalies[2]!.missingReceipt!.gapVnd).toBe(25_000);
  });

  it("lets the seeded template receipt be confirmed through ingest (MW-499)", async () => {
    const budget = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    const receipts = new MemoryIngestStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => CANVAS_NOW,
      locale: "en",
      budget: { store: budget, menus },
      planStore: createMemoryPlanStore(),
      receipts,
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus, now: () => CANVAS_NOW },
      schedule: { planStore: createMemoryPlanStore() },
      ingest: { store: receipts, now: () => CANVAS_NOW },
    });
    const res = await fetch(
      `${runner.urls.ingest}/receipts/${DEMO_TEMPLATE_RECEIPT_ID}/confirm-template`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": DEMO_USER_ID },
        body: JSON.stringify({ receiptId: DEMO_TEMPLATE_RECEIPT_ID, accept: true }),
      },
    );
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, data: { state: "parsed" } });
  });

  it("stores the seeded unknown receipt in ingest so it opens from the unusual list (MW-414)", async () => {
    const budget = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    const receipts = new MemoryIngestStore();
    const deps = {
      userId: DEMO_USER_ID,
      now: () => CANVAS_NOW,
      locale: "en" as const,
      budget: { store: budget, menus },
      planStore: createMemoryPlanStore(),
      receipts,
    };
    await seedDemoData(deps);
    await seedDemoData(deps);
    const anomaly = (await budget.find(DEMO_USER_ID))!.anomalies.find(
      (a) => a.kind === "unknown_receipt",
    )!;
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: budget, weeklyMenuStore: menus, now: () => CANVAS_NOW },
      schedule: { planStore: createMemoryPlanStore() },
      ingest: { store: receipts, now: () => CANVAS_NOW },
    });
    const res = await fetch(`${runner.urls.ingest}/receipts/${anomaly.receiptId}`, {
      headers: { "x-user-id": DEMO_USER_ID },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      data: {
        receipt: {
          receiptId: anomaly.receiptId,
          amountVnd: anomaly.receipt.amountVnd,
          bankTransactionRef: anomaly.receipt.bankTransactionRef,
        },
      },
    });
    // Not a second item waiting for confirmation.
    expect(body.data.state).not.toBe("needs_confirmation");
  });
});
