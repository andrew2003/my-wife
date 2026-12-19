import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetCycleReadResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const headers = { "x-user-id": "u1" };

async function onboarded() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  return store;
}

describe("GET /budget/cycles/:cycleId", () => {
  const OLD = "cycle-old";

  /** The onboarded cycle becomes the current one; a closed earlier cycle is kept in pastCycles. */
  async function withPastCycle() {
    const store = await onboarded();
    const record = store.get("u1")!;
    const category = record.categories.find((c) => c.kind === "variable" && c.cycleLimitVnd > 0)!;
    const oldCategory = { ...category, id: "old-cat", cycleLimitVnd: 1_000_000 };
    record.pastCycles = [
      {
        cycle: { ...record.cycle, id: OLD, sequence: 1, state: "closed" },
        categories: [oldCategory],
        plan: undefined,
        plannedItems: [],
        publishedPlanWeeks: [],
      } as never,
    ];
    record.transactions.push({
      id: "t-old",
      receiptId: "r-old",
      bankTransactionRef: "b-old",
      bankAccountId: category.bankAccountId,
      cycleId: OLD,
      categoryId: oldCategory.id,
      direction: "out",
      amountVnd: 350_000,
      occurredAt: "2026-02-04T05:00:00.000Z",
      memo: "m",
      counterparty: null,
      transactionType: "coded_unplanned",
      reconciliationResult: "unplanned",
      announced: true,
    } as never);
    return { store, record, oldCategory };
  }

  it("requires the gateway user id", async () => {
    const app = await createApp(config);
    const res = await app.inject({ method: "GET", url: `/budget/cycles/${OLD}` });
    expect(res.statusCode).toBe(401);
  });

  it("reads a closed cycle with the spent and remaining limit of each category", async () => {
    const { store, oldCategory } = await withPastCycle();
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: `/budget/cycles/${OLD}`, headers });
    expect(res.statusCode).toBe(200);
    const parsed = BudgetCycleReadResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    expect(parsed.data.cycle).toMatchObject({ id: OLD, sequence: 1, state: "closed" });
    expect(parsed.data.categories).toHaveLength(1);
    expect(parsed.data.categories[0]).toMatchObject({
      category: { id: oldCategory.id },
      cycleSpentVnd: 350_000,
      cycleRemainingVnd: 650_000,
    });
  });

  it("reads the cycle in force without the figures of an earlier one", async () => {
    const { store, record } = await withPastCycle();
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({
      method: "GET",
      url: `/budget/cycles/${record.cycle.id}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const parsed = BudgetCycleReadResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    expect(parsed.data.categories).toHaveLength(record.categories.length);
    expect(parsed.data.categories.map((c) => c.category.id)).not.toContain("old-cat");
  });

  it("reads the next draft, so its length is known when it is signed", async () => {
    const { store, record } = await withPastCycle();
    record.nextDraft = {
      cycle: { ...record.cycle, id: "cycle-next", sequence: 9, weeks: 6, state: "draft" },
      categories: record.categories.map((c) => ({ ...c })),
      announced: true,
    };
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/budget/cycles/cycle-next", headers });
    expect(res.statusCode).toBe(200);
    const parsed = BudgetCycleReadResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    expect(parsed.data.cycle).toMatchObject({ id: "cycle-next", weeks: 6 });
    expect(parsed.data.categories.every((c) => c.cycleSpentVnd === 0)).toBe(true);
  });

  it("answers a typed 404 for an unknown cycle, a cycle of nobody, or a user with no budget", async () => {
    const { store } = await withPastCycle();
    const app = await createApp(config, { store, now: () => NOW });
    for (const [url, user] of [
      ["/budget/cycles/nope", "u1"],
      [`/budget/cycles/${OLD}`, "someone-else"],
    ] as const) {
      const res = await app.inject({ method: "GET", url, headers: { "x-user-id": user } });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
  });
});
