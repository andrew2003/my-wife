import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createUnknownSpendHandlers, type UnknownReceipt } from "../src/unknown-spend";

const NOW = new Date("2026-03-05T10:00:00Z");

const unknownEvent = (receiptId: string): EventEnvelope =>
  ({
    id: `ev-${receiptId}`,
    type: "receipt.unknown",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { receiptId, templateFingerprint: "fp", sender: "alerts@bank.example" },
  }) as unknown as EventEnvelope;

const leg = (over: Partial<UnknownReceipt>): UnknownReceipt => ({
  bankTransactionRef: "ref-1",
  bankAccountHint: "MAIN",
  direction: "out",
  amountVnd: 500_000,
  occurredAt: NOW.toISOString(),
  memo: "coffee shop",
  counterparty: null,
  ...over,
});

async function seeded(facts: Record<string, UnknownReceipt>) {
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
  record.cycle.state = "running";
  const published: EventEnvelope[] = [];
  const h = createUnknownSpendHandlers({
    store,
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: (e) => void published.push(e),
    readReceipt: async (_u, receiptId) => facts[receiptId],
    readSettings: async () => ({}),
  });
  return { store, record, h, published };
}

const asked = (p: EventEnvelope[]) => p.filter((e) => e.type === "ask.budget_category");

describe("an unknown-layout transfer leg is not category spend", () => {
  const ids = (r: { accounts: { id: string }[] }) => r.accounts.map((a) => a.id);
  const table: { name: string; facts: UnknownReceipt; prepare?: (r: never) => void }[] = [
    { name: "own-account memo MW-DC", facts: leg({ memo: "MW-DC-MAIN-SAV" }) },
    { name: "cycle funding code memo", facts: leg({ memo: "MW-F-C3-SAV chuyen khoan" }) },
  ];
  for (const row of table) {
    it(`asks nothing for ${row.name}`, async () => {
      const s = await seeded({ r1: row.facts });
      await s.h.onReceiptUnknown(unknownEvent("r1"));
      expect(asked(s.published)).toHaveLength(0);
      expect(s.store.get("u1")!.anomalies).toHaveLength(0);
      expect(s.store.get("u1")!.transactions).toHaveLength(0);
    });
  }

  it("asks nothing for a leg that pairs with a held incoming leg of another own account", async () => {
    const s = await seeded({ r1: leg({ memo: "chuyen tien" }) });
    const [main, sav] = ids(s.record).length ? s.record.accounts : [];
    s.record.pendingLegs.push({
      receiptId: "r-in",
      bankTransactionRef: "ref-in",
      bankAccountId: sav!.id,
      direction: "in",
      amountVnd: 500_000,
      occurredAt: NOW.toISOString(),
      memo: "chuyen tien",
    });
    expect(main!.code).toBe("MAIN");
    await s.h.onReceiptUnknown(unknownEvent("r1"));
    expect(asked(s.published)).toHaveLength(0);
    expect(s.store.get("u1")!.anomalies).toHaveLength(0);
  });

  it("still asks for an ordinary purchase", async () => {
    const s = await seeded({ r1: leg({}) });
    await s.h.onReceiptUnknown(unknownEvent("r1"));
    expect(asked(s.published)).toHaveLength(1);
  });
});

describe("one bank reference opens at most one question", () => {
  it("does not open a second anomaly for another receipt with the same reference", async () => {
    const s = await seeded({ r1: leg({}), r2: leg({}) });
    await s.h.onReceiptUnknown(unknownEvent("r1"));
    await s.h.onReceiptUnknown(unknownEvent("r2"));
    expect(asked(s.published)).toHaveLength(1);
    expect(s.store.get("u1")!.anomalies).toHaveLength(1);
  });
});
