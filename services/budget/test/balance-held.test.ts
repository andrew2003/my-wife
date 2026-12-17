/**
 * The weekly balance check reads the held list (MW-415, #1011): money the cycle could not book
 * still left the account and has a bank receipt, so it is no unexplained gap.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import type { UnknownReceipt } from "../src/unknown-spend";

const T0 = "2026-03-01T00:00:00.000Z";
const BEFORE = "2026-03-04T00:00:00.000Z";
const OPENED_AT = "2026-03-05T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const NOW = new Date("2026-03-08T01:00:00Z");
const START_VND = 5_000_000;
const AMOUNT_VND = 200_000;

interface Spend {
  memo?: string;
  currency?: string;
  amount?: number;
  direction?: "in" | "out";
  hint?: string;
  at?: string;
  ref?: string;
}

async function seeded(state: "awaiting_funds" | "running" | "closing" | "closed" = "running") {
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
  record.cycle.state = state;
  record.cycle.openedAt = state === "awaiting_funds" ? null : OPENED_AT;
  record.openedAnnounced = true;
  const spending = record.accounts.find((a) => a.kind === "spending")!;
  const published: EventEnvelope[] = [];
  const facts = (o: Spend = {}): UnknownReceipt => ({
    bankTransactionRef: o.ref ?? "spend",
    bankAccountHint: o.hint ?? spending.code,
    direction: o.direction ?? "out",
    amountVnd: o.amount ?? AMOUNT_VND,
    occurredAt: o.at ?? BEFORE,
    memo: o.memo ?? "coffee",
    counterparty: null,
  });
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => void published.push(e),
    readReceipt: async () => facts(),
    // The user rejected the read; ingest publishes no event about it.
    isReceiptRejected: async () => true,
  });
  const parsed = (o: Spend = {}) =>
    app.onReceiptParsed({
      id: `ev-${o.ref ?? "spend"}`,
      type: "receipt.parsed",
      occurredAt: NOW.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: {
        ...facts(o),
        receiptId: `r-${o.ref ?? "spend"}`,
        currency: o.currency ?? "VND",
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  const unknown = () =>
    app.onReceiptUnknown({
      id: "ev-unknown",
      type: "receipt.unknown",
      occurredAt: NOW.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { receiptId: "r-spend", templateFingerprint: "fp" },
    } as unknown as EventEnvelope);
  const snapshot = (balanceVnd: number, takenAt: string) =>
    app.inject({
      method: "POST",
      url: "/budget/balance-snapshots",
      headers: { "x-user-id": "u1" },
      payload: { bankAccountId: spending.id, balanceVnd, takenAt },
    });
  /** The differences reported between a snapshot at T0 and one at T1 that moved by `delta`. */
  const check = async (delta: number) => {
    await snapshot(START_VND, T0);
    await snapshot(START_VND + delta, T1);
    return published
      .filter((e) => e.type === "balance.discrepancy_found")
      .map((e) => (e.payload as { differenceVnd: number }).differenceVnd);
  };
  return { app, record, ledger: () => store.get("u1")!, parsed, unknown, check };
}

describe("balance check with a held pre-cycle outflow between two snapshots", () => {
  it.each<{ name: string; spend: Spend }>([
    { name: "an uncoded payment", spend: { memo: "coffee" } },
    { name: "a bank fee", spend: { memo: "phi thuong nien" } },
    { name: "a cash withdrawal", spend: { memo: "ATM withdrawal" } },
    { name: "a foreign card payment", spend: { memo: "shop", currency: "USD" } },
    { name: "a coded transfer with no previous cycle", spend: { memo: "AN" } },
  ])("reports nothing for $name", async ({ spend }) => {
    const s = await seeded();
    await s.parsed(spend);
    await s.parsed(spend); // redelivery counts once
    expect(s.ledger().transactions).toEqual([]);
    expect(s.ledger().heldReceipts).toHaveLength(1);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });

  it("reports nothing for a fee held while funds are awaited", async () => {
    const s = await seeded("awaiting_funds");
    await s.parsed({ memo: "phi thuong nien" });
    expect(s.ledger().heldReceipts).toHaveLength(1);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });

  // A `closing` cycle takes its late fee (MW-446); a closed one without a stored split cannot.
  it.each([
    { state: "closing" as const, booked: 1, held: 0 },
    { state: "closed" as const, booked: 0, held: 1 },
  ])(
    "reports nothing for a late fee while the cycle is $state",
    async ({ state, booked, held }) => {
      const s = await seeded(state);
      await s.parsed({ memo: "phi thuong nien", at: "2026-03-06T00:00:00.000Z" });
      expect(s.ledger().transactions).toHaveLength(booked);
      expect(s.ledger().heldReceipts ?? []).toHaveLength(held);
      expect(await s.check(-AMOUNT_VND)).toEqual([]);
      await s.app.close();
    },
  );

  it.each<{ name: string; spend: Spend; delta: number; reported: number[] }>([
    {
      name: "money missing beyond the held outflow",
      spend: {},
      delta: -AMOUNT_VND - 50_000,
      reported: [-50_000],
    },
    {
      name: "a held outflow the balance does not show",
      spend: {},
      delta: 0,
      reported: [AMOUNT_VND],
    },
    {
      name: "a held outflow of another account",
      spend: { hint: "SAV" },
      delta: -AMOUNT_VND,
      reported: [-AMOUNT_VND],
    },
    {
      name: "a held outflow before the previous snapshot",
      spend: { at: "2026-02-28T00:00:00.000Z" },
      delta: -AMOUNT_VND,
      reported: [-AMOUNT_VND],
    },
  ])("still reports $name", async ({ spend, delta, reported }) => {
    const s = await seeded();
    await s.parsed(spend);
    expect(await s.check(delta)).toEqual(reported);
    await s.app.close();
  });

  it.each<{ name: string; state: "running" | "closed"; delta: number; spend?: Spend }>([
    { name: "a held inflow", state: "closed", delta: AMOUNT_VND, spend: { direction: "in" } },
    { name: "a held amount of zero", state: "running", delta: -AMOUNT_VND, spend: { amount: 0 } },
    {
      name: "a held negative amount",
      state: "running",
      delta: -AMOUNT_VND,
      spend: { amount: -AMOUNT_VND },
    },
    { name: "an entry without facts", state: "closed", delta: -AMOUNT_VND },
  ])("does not count $name", async ({ state, delta, spend }) => {
    const s = await seeded(state);
    await (spend ? s.parsed(spend) : s.unknown());
    expect(s.ledger().heldReceipts).toHaveLength(1);
    expect(await s.check(delta)).toEqual([delta]);
    await s.app.close();
  });

  // A rejected read and one the user has not decided on look the same: no `receipt.parsed`.
  it("still reports the gap of a held unknown read that was rejected or not decided", async () => {
    const s = await seeded();
    await s.unknown();
    expect(s.ledger().heldReceipts).toHaveLength(1);
    expect(await s.check(-AMOUNT_VND)).toEqual([-AMOUNT_VND]);
    await s.app.close();
  });

  it.each<{ name: string; state: "running" | "closed" }>([
    { name: "kept with its facts", state: "running" },
    { name: "kept without facts", state: "closed" },
  ])("counts an unknown read $name once the user confirmed it", async ({ state }) => {
    const s = await seeded(state);
    await s.unknown();
    await s.parsed();
    await s.parsed(); // redelivery
    await s.unknown(); // late redelivery of the first event
    expect(s.ledger().heldReceipts).toHaveLength(1);
    expect(s.ledger().audit.filter((a) => a.action === "receipt_held")).toHaveLength(2);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });

  it("counts a confirmed read dated after the opening that no rule books", async () => {
    const s = await seeded();
    const at = "2026-03-06T00:00:00.000Z";
    s.ledger().heldReceipts = [
      {
        receiptId: "r-spend",
        cycleId: s.record.cycle.id,
        cycleState: "awaiting_funds",
        heldAt: at,
      },
    ];
    await s.parsed({ at });
    expect(s.ledger().transactions).toEqual([]);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });

  it("counts a held receipt that was booked afterwards only once", async () => {
    const s = await seeded();
    await s.parsed({ memo: "AN" });
    s.record.previousCycle = {
      id: "prev",
      state: "closed",
      categories: s.record.categories.map((c) => ({ id: `prev-${c.id}`, shortCode: c.shortCode })),
    };
    await s.parsed({ memo: "AN" });
    expect(s.ledger().transactions).toHaveLength(1);
    expect(await s.check(-AMOUNT_VND)).toEqual([]);
    await s.app.close();
  });
});
