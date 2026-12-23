import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import type { ReceiptStateRead } from "../src/receipt-reader";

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
  const record = store.get("u1")!;
  record.cycle.firstDay = "2026-03-02";
  record.cycle.state = "running";
  return { store, record };
}

const read = (
  over: Partial<ReceiptStateRead["facts"]> = {},
  extra: Partial<ReceiptStateRead> = {},
) =>
  ({
    state: "needs_confirmation",
    facts: {
      bankTransactionRef: "ref-1",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 120_000,
      occurredAt: "2026-03-04T08:02:00.000Z",
      memo: "Coffee with a friend",
      counterparty: null,
      ...over,
    },
    ...extra,
  }) as ReceiptStateRead;

function addUnknown(record: Awaited<ReturnType<typeof onboarded>>["record"], receiptId: string) {
  record.anomalies.push({
    id: `a-${receiptId}`,
    kind: "unknown_receipt",
    receiptId,
    cycleId: record.cycle.id,
    questionId: `q-${receiptId}`,
    expiresAt: "2026-03-06T00:00:00.000Z",
    receipt: read().facts,
    state: "open",
    resolvedCategoryId: null,
    transactionId: null,
    openedAnnounced: true,
    resolvedAnnounced: false,
  });
}

async function overview(
  store: MemorySampleBudgetStore,
  readReceiptState: (userId: string, receiptId: string) => Promise<ReceiptStateRead | undefined>,
) {
  const app = await createApp(config, { store, now: () => NOW, readReceiptState });
  const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
  expect(res.statusCode).toBe(200);
  const parsed = BudgetOverviewResponseSchema.parse(res.json());
  if (!parsed.ok) throw new Error("expected ok");
  return parsed.data.anomalies;
}

describe("receipts waiting for template confirmation in the overview", () => {
  it("lists the read amount, direction, time, memo and category code", async () => {
    const { store, record } = await onboarded();
    const category = record.categories.find((c) => c.shortCode === "AN")!;
    const item = {
      id: "pi-1",
      categoryId: category.id,
      number: 1,
      amountVnd: 120_000,
      transferCode: "MW-C01W1-AN-01",
      status: "planned" as const,
    };
    record.plannedItems.push(item);
    addUnknown(record, "r1");
    const anomalies = await overview(store, async () =>
      read({ memo: `Coffee ${item.transferCode} thanks` }),
    );
    expect(anomalies).toEqual([
      {
        id: "confirm-r1",
        kind: "needs_confirmation",
        subjectRef: "receipt:r1",
        receipt: {
          receiptId: "r1",
          reason: "new_layout",
          direction: "out",
          amountVnd: 120_000,
          occurredAt: "2026-03-04T08:02:00.000Z",
          memo: `Coffee ${item.transferCode} thanks`,
          shortCode: category.shortCode,
        },
      },
    ]);
  });

  it("gives a null code when the memo holds none", async () => {
    const { store, record } = await onboarded();
    addUnknown(record, "r1");
    const anomalies = await overview(store, async () => read());
    expect(anomalies[0]?.receipt).toMatchObject({ reason: "new_layout", shortCode: null });
  });

  it("lists a held receipt without facts from the facts read in ingest", async () => {
    const { store, record } = await onboarded();
    record.heldReceipts = [
      { receiptId: "h1", cycleId: record.cycle.id, cycleState: "draft", heldAt: NOW.toISOString() },
    ];
    const anomalies = await overview(store, async () => read({ direction: "in" }));
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).toMatchObject({
      kind: "needs_confirmation",
      receipt: { receiptId: "h1", direction: "in", amountVnd: 120_000 },
    });
  });

  it("leaves receipts that are not waiting as they were", async () => {
    const { store, record } = await onboarded();
    addUnknown(record, "r1");
    const anomalies = await overview(store, async () => read({}, { state: "parsed" }));
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).toMatchObject({ kind: "unknown_receipt", subjectRef: "receipt:r1" });
  });

  it("says in a header that a receipt state could not be read", async () => {
    const { store, record } = await onboarded();
    addUnknown(record, "r1");
    const header = async (readReceiptState: () => Promise<ReceiptStateRead | undefined>) => {
      const app = await createApp(config, { store, now: () => NOW, readReceiptState });
      const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
      expect(res.statusCode).toBe(200);
      return res.headers["x-receipt-state"];
    };
    expect(
      await header(async () => {
        throw new Error("ingest down");
      }),
    ).toBe("unavailable");
    expect(await header(async () => read())).toBeUndefined();
    expect(await header(async () => undefined)).toBeUndefined();
  });

  it("still answers when ingest cannot be read", async () => {
    const { store, record } = await onboarded();
    addUnknown(record, "r1");
    const anomalies = await overview(store, async () => {
      throw new Error("down");
    });
    expect(anomalies[0]).toMatchObject({ kind: "unknown_receipt" });
  });
});

describe("a rejected held receipt in the overview", () => {
  const cases: [string, (() => Promise<boolean>) | undefined, number][] = [
    ["rejected by the user", async () => true, 0],
    ["not rejected (ingest has no facts)", async () => false, 1],
    ["rejection cannot be told", async () => Promise.reject(new Error("down")), 1],
    ["no rejection check wired", undefined, 1],
  ];
  it.each(cases)("%s: %i unknown_receipt rows remain", async (_name, isReceiptRejected, rows) => {
    const { store, record } = await onboarded();
    record.heldReceipts = [
      {
        receiptId: "r1",
        cycleId: record.cycle.id,
        cycleState: record.cycle.state,
        heldAt: NOW.toISOString(),
      },
    ];
    const app = await createApp(config, {
      store,
      now: () => NOW,
      readReceiptState: async () => undefined,
      ...(isReceiptRejected ? { isReceiptRejected } : {}),
    });
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const parsed = BudgetOverviewResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    expect(parsed.data.anomalies.filter((a) => a.kind === "unknown_receipt")).toHaveLength(rows);
  });
});
