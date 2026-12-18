import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  AnswerBalanceGapResponseSchema,
  BudgetOverviewResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { suggestGapCategory } from "../src/balance-check";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-08T01:00:00Z");
const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const headers = { "x-user-id": "u1" };

async function setup(settings: Record<string, unknown> = {}) {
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
  } as unknown as EventEnvelope);
  const record = (await store.find("u1"))!;
  record.cycle.firstDay = "2026-03-02";
  record.cycle.state = "running";
  const published: EventEnvelope[] = [];
  const app = createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => void published.push(e),
    readSettings: async () => settings,
  });
  const accountId = record.accounts.find((a) => a.kind === "spending")!.id;
  const snapshot = (balanceVnd: number, takenAt: string) =>
    app.inject({
      method: "POST",
      url: "/budget/balance-snapshots",
      headers,
      payload: { bankAccountId: accountId, balanceVnd, takenAt },
    });
  const anomalies = async () => {
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const parsed = BudgetOverviewResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    return parsed.data.anomalies;
  };
  const answer = (id: string, body: unknown) =>
    app.inject({
      method: "POST",
      url: `/budget/anomalies/${id}/balance-gap`,
      headers,
      payload: body as object,
    });
  return { store, record, app, accountId, snapshot, anomalies, answer, published };
}

describe("missing_receipt anomaly from the weekly balance check", () => {
  const cases = [
    { name: "gap equal to the default tolerance", settings: {}, after: 999_000, opens: false },
    { name: "gap one VND over the default tolerance", settings: {}, after: 998_999, opens: true },
    { name: "large gap", settings: {}, after: 700_000, opens: true },
    {
      name: "custom tolerance accepts a gap that the default would not",
      settings: { "budget.balance_tolerance_vnd": 5000 },
      after: 996_000,
      opens: false,
    },
    {
      name: "custom tolerance, gap above it",
      settings: { "budget.balance_tolerance_vnd": 5000 },
      after: 994_999,
      opens: true,
    },
    {
      name: "money in that the ledger lacks is not a missing receipt",
      settings: {},
      after: 1_300_000,
      opens: false,
    },
  ];
  it.each(cases)("$name", async ({ settings, after, opens }) => {
    const { snapshot, anomalies, accountId } = await setup(settings);
    await snapshot(1_000_000, T0);
    await snapshot(after, T1);
    const rows = (await anomalies()).filter((a) => a.kind === "missing_receipt");
    if (!opens) return expect(rows).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      subjectRef: `account:${accountId}`,
      missingReceipt: { bankAccountId: accountId, gapVnd: 1_000_000 - after, takenAt: T1 },
    });
    expect(typeof rows[0]!.missingReceipt!.suggestedCategoryId).toBe("string");
  });

  it("offers one category that is a variable category of the account", async () => {
    const { snapshot, anomalies, record, accountId } = await setup();
    await snapshot(1_000_000, T0);
    await snapshot(900_000, T1);
    const id = (await anomalies())[0]!.missingReceipt!.suggestedCategoryId;
    const category = record.categories.find((c) => c.id === id)!;
    expect(category.kind).toBe("variable");
    expect(category.bankAccountId).toBe(accountId);
  });

  it("lists one row however often the overview is read", async () => {
    const { snapshot, anomalies } = await setup();
    await snapshot(1_000_000, T0);
    await snapshot(900_000, T1);
    await anomalies();
    expect(await anomalies()).toHaveLength(1);
  });
});

describe("suggestGapCategory (pure)", () => {
  const c = (id: string, over: object = {}) => ({
    id,
    kind: "variable",
    bankAccountId: "acc",
    shortCode: id.toUpperCase(),
    ...over,
  });
  const out = (categoryId: string, amountVnd: number) => ({
    direction: "out" as const,
    categoryId,
    amountVnd,
  });
  const cases = [
    {
      name: "the variable category of the account with the most spending",
      categories: [c("a"), c("b")],
      transactions: [out("a", 10), out("b", 50)],
      expected: "b",
    },
    {
      name: "the first one when nothing was spent",
      categories: [c("a"), c("b")],
      transactions: [],
      expected: "a",
    },
    {
      name: "other accounts and fixed categories are skipped",
      categories: [c("a", { bankAccountId: "x" }), c("f", { kind: "fixed" }), c("b")],
      transactions: [out("a", 99), out("f", 99)],
      expected: "b",
    },
    {
      name: "the bank fees category is never suggested",
      categories: [c("bf", { shortCode: "BF" }), c("b")],
      transactions: [out("bf", 99)],
      expected: "b",
    },
    {
      name: "any variable category when the account has none",
      categories: [c("a", { bankAccountId: "x" })],
      transactions: [],
      expected: "a",
    },
    {
      name: "none when the cycle has no variable category",
      categories: [],
      transactions: [],
      expected: null,
    },
  ];
  it.each(cases)("$name", ({ categories, transactions, expected }) => {
    expect(suggestGapCategory({ categories, transactions } as never, "acc")).toBe(expected);
  });
});

describe("POST /budget/anomalies/:id/balance-gap", () => {
  async function withGap() {
    const s = await setup();
    await s.snapshot(1_000_000, T0);
    await s.snapshot(925_000, T1);
    const row = (await s.anomalies())[0]!;
    return { ...s, row };
  }

  it("books the gap to the chosen category by code and closes the anomaly", async () => {
    const { answer, row, record, store, anomalies, published, accountId, snapshot } =
      await withGap();
    const category = record.categories.find((c) => c.kind === "variable" && c.shortCode !== "BF")!;
    const res = await answer(row.id, { target: "category", categoryId: category.id });
    expect(res.statusCode).toBe(200);
    const body = AnswerBalanceGapResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data).toMatchObject({
      anomalyId: row.id,
      categoryId: category.id,
      amountVnd: 75_000,
    });
    const txn = (await store.find("u1"))!.transactions.find(
      (t) => t.id === body.data.transactionId,
    )!;
    expect(txn).toMatchObject({
      direction: "out",
      amountVnd: 75_000,
      categoryId: category.id,
      bankAccountId: accountId,
      cycleId: record.cycle.id,
    });
    expect(await anomalies()).toEqual([]);
    expect(published.filter((e) => e.type === "anomaly.resolved")).toHaveLength(1);
    expect(published.some((e) => e.type === "txn.recorded")).toBe(true);
    // The booked entry is the money the gap named: the next week starts from the same balance.
    await snapshot(925_000, "2026-03-15T00:00:00.000Z");
    expect(await anomalies()).toEqual([]);
    expect(published.filter((e) => e.type === "balance.discrepancy_found")).toHaveLength(1);
  });

  it("books a bank fee to the system category BF, created when missing", async () => {
    const { answer, row, store } = await withGap();
    const res = await answer(row.id, { target: "bank_fee" });
    expect(res.statusCode).toBe(200);
    const after = (await store.find("u1"))!;
    const bf = after.categories.find((c) => c.shortCode === "BF")!;
    expect(bf).toBeDefined();
    const txn = after.transactions.find((t) => t.categoryId === bf.id)!;
    expect(txn).toMatchObject({ transactionType: "bank_fee", amountVnd: 75_000, direction: "out" });
    expect(after.audit.length).toBeGreaterThan(0);
  });

  it("answers an anomaly only once", async () => {
    const { answer, row } = await withGap();
    expect((await answer(row.id, { target: "bank_fee" })).statusCode).toBe(200);
    expect((await answer(row.id, { target: "bank_fee" })).statusCode).toBe(404);
  });

  it("refuses a category the cycle does not have, an unknown anomaly and a bad body", async () => {
    const { answer, row, anomalies } = await withGap();
    expect((await answer(row.id, { target: "category", categoryId: "nope" })).statusCode).toBe(400);
    expect((await answer("missing", { target: "bank_fee" })).statusCode).toBe(404);
    expect((await answer(row.id, { target: "category" })).statusCode).toBe(400);
    expect((await answer(row.id, { amountVnd: 5 })).statusCode).toBe(400);
    expect(await anomalies()).toHaveLength(1);
  });

  it("needs a signed-in user", async () => {
    const { app, row } = await withGap();
    const res = await app.inject({
      method: "POST",
      url: `/budget/anomalies/${row.id}/balance-gap`,
      payload: { target: "bank_fee" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("does not book while the cycle is not running", async () => {
    const { answer, row, record, store } = await withGap();
    record.cycle.state = "closed";
    expect((await answer(row.id, { target: "bank_fee" })).statusCode).toBe(409);
    expect((await store.find("u1"))!.transactions).toHaveLength(0);
  });
});
