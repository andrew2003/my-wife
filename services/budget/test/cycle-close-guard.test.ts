/**
 * Closing guards (#1022, spec 10 section 3): the cycle closer itself refuses to close while an
 * unknown expense of the cycle is open or money waits for a category, and a reversal arriving
 * while the cycle is `closing` is netted against its charge.
 */
import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createRefundTransferHandler } from "../src/refund-wiring";
import { createCycleCloser } from "../src/surplus";
import { createTransactionHandler, getCategoryBalances } from "../src/transactions";

const NOW = new Date("2026-03-30T10:00:00Z");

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
  record.cycle.state = "closing";
  const published: EventEnvelope[] = [];
  const publish = (e: EventEnvelope) => void published.push(e);
  const category = record.categories.find((c) => c.shortCode === "AN")!;
  return { store, record, newId, publish, published, category };
}
type S = Awaited<ReturnType<typeof seeded>>;

const openAnomaly = (s: S, state: "open" | "resolved") =>
  s.record.anomalies.push({
    id: "a1",
    kind: "unknown_receipt",
    receiptId: "r-x",
    cycleId: s.record.cycle.id,
    questionId: "q1",
    expiresAt: "2026-04-01T00:00:00.000Z",
    receipt: {
      bankTransactionRef: "ref-x",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 50_000,
      occurredAt: "2026-03-28T05:00:00Z",
      memo: "coffee",
      counterparty: null,
    },
    state,
    resolvedCategoryId: null,
    transactionId: null,
    openedAnnounced: true,
    resolvedAnnounced: true,
  });

describe("the cycle closer with an unknown expense", () => {
  const cases = [
    { name: "open expense", state: "open" as const, closes: false },
    { name: "settled expense", state: "resolved" as const, closes: true },
  ];
  it.each(cases)("$name", async ({ state, closes }) => {
    const s = await seeded();
    openAnomaly(s, state);
    const closer = createCycleCloser({ store: s.store, now: () => NOW, publish: s.publish });
    const result = await closer("u1");
    expect(result.ok).toBe(closes);
    if (!closes) {
      expect(result).toEqual({ ok: false, error: { code: "budget.cycle_has_open_unknown" } });
      expect(s.store.get("u1")!.cycle.state).toBe("closing");
      expect(s.published.filter((e) => e.type === "cycle.closed")).toHaveLength(0);
    } else {
      expect(s.store.get("u1")!.cycle.state).toBe("closed");
    }
  });
});

describe("a reversal while the cycle is closing", () => {
  const cases = [
    { name: "partial", back: 50_000, spent: 150_000 },
    { name: "full", back: 200_000, spent: 0 },
  ];
  it.each(cases)("$name reversal is netted against its charge", async ({ back, spent }) => {
    const s = await seeded();
    s.record.transactions.push({
      id: "orig-o1",
      cycleId: s.record.cycle.id,
      receiptId: "r-o1",
      bankTransactionRef: "o1",
      bankAccountId: s.category.bankAccountId,
      direction: "out",
      amountVnd: 200_000,
      occurredAt: "2026-03-28T10:00:00Z",
      memo: "an",
      counterparty: "Shop A",
      transactionType: "coded_unplanned",
      reconciliationResult: "unplanned",
      categoryId: s.category.id,
      announced: true,
    });
    const handle = createRefundTransferHandler({
      store: s.store,
      now: () => NOW,
      newId: s.newId,
      publish: s.publish,
    });
    const coded = createTransactionHandler({
      store: s.store,
      now: () => NOW,
      newId: s.newId,
      publish: s.publish,
    });
    const ev = {
      id: "ev-f1",
      type: "receipt.parsed",
      occurredAt: NOW.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: {
        receiptId: "r-f1",
        bankTransactionRef: "f1",
        bankAccountHint: "MAIN",
        direction: "in",
        amountVnd: back,
        currency: "VND",
        counterparty: "Shop A",
        memo: "",
        occurredAt: NOW.toISOString(),
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope;
    await coded(ev);
    await handle(ev);

    const rec = s.store.get("u1")!;
    expect(rec.transactions.find((t) => t.bankTransactionRef === "f1")).toMatchObject({
      transactionType: "refund",
      refundOfTransactionId: "orig-o1",
      restoredVnd: back,
    });
    expect(getCategoryBalances(rec).find((b) => b.categoryId === s.category.id)!.spentVnd).toBe(
      spent,
    );
    expect(rec.audit.some((a) => a.action === "transaction_recorded")).toBe(true);
  });
});
