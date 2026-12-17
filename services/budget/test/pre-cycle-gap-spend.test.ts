/**
 * Spending made before the cycle opened is gap spending, however late its receipt arrives
 * (MW-413, #1007): the previous cycle takes it as unplanned, the running cycle never does.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { buildOverview } from "../src/overview";
import { getCategoryBalances, isGapSpend } from "../src/transactions";
import type { UnknownReceipt } from "../src/unknown-spend";

/** 00:00:30 on 5 March in Asia/Ho_Chi_Minh, still 4 March in UTC. */
const OPENED_AT = "2026-03-04T17:00:30.000Z";
const NOW = new Date("2026-03-10T10:00:00Z");

type State = "awaiting_funds" | "running" | "closing" | "closed";

interface R {
  ref: string;
  at: string;
  amount?: number;
  direction?: "in" | "out";
  hint?: string;
  memo?: string;
  currency?: string;
}

const receipt = (o: R): EventEnvelope =>
  ({
    id: `ev-${o.ref}`,
    type: "receipt.parsed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: {
      receiptId: `r-${o.ref}`,
      bankTransactionRef: o.ref,
      bankAccountHint: o.hint ?? "MAIN",
      direction: o.direction ?? "out",
      amountVnd: o.amount ?? 900_000_000,
      currency: o.currency ?? "VND",
      counterparty: null,
      memo: o.memo ?? "AN",
      occurredAt: o.at,
      source: "email",
      fxProvisional: false,
    },
  }) as unknown as EventEnvelope;

const unknownEvent = (receiptId: string): EventEnvelope =>
  ({
    id: `ev-${receiptId}`,
    type: "receipt.unknown",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { receiptId, templateFingerprint: "fp" },
  }) as unknown as EventEnvelope;

interface Seed {
  state?: State;
  previous?: boolean;
  openedAt?: string | null;
  unknownAt?: string;
}

async function seeded(o: Seed = {}) {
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
  record.cycle.state = o.state ?? "running";
  record.cycle.firstDay = "2026-03-05";
  record.cycle.openedAt = o.openedAt === undefined ? OPENED_AT : o.openedAt;
  record.openedAnnounced = true;
  if (o.previous ?? true) {
    record.previousCycle = {
      id: "prev",
      state: "closed",
      categories: record.categories.map((c) => ({ id: `prev-${c.id}`, shortCode: c.shortCode })),
    };
  }
  const published: EventEnvelope[] = [];
  const fail = { publish: false };
  const unknownFacts: UnknownReceipt = {
    bankTransactionRef: "u",
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd: 900_000_000,
    occurredAt: o.unknownAt ?? "2026-03-04T17:00:00.000Z",
    memo: "coffee",
    counterparty: null,
  };
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => {
      if (fail.publish) throw new Error("bus down");
      published.push(e);
    },
    readReceipt: async () => unknownFacts,
  });
  const ledger = () => store.get("u1")!;
  const running = () => ledger().transactions.filter((t) => t.cycleId === record.cycle.id);
  const listed = () => buildOverview(ledger(), NOW, 1000).anomalies.map((a) => a.subjectRef);
  const spent = () => getCategoryBalances(ledger()).reduce((sum, c) => sum + c.spentVnd, 0);
  const audits = (action: string) => ledger().audit.filter((a) => a.action === action);
  const types = () => published.map((e) => e.type);
  return { store, record, app, published, fail, ledger, running, listed, spent, audits, types };
}

describe("isGapSpend", () => {
  it.each([
    { name: "one millisecond before", at: "2026-03-04T17:00:29.999Z", gap: true },
    { name: "at the opening instant", at: OPENED_AT, gap: false },
    { name: "the opening instant without millis", at: "2026-03-04T17:00:30Z", gap: false },
    { name: "one millisecond after", at: "2026-03-04T17:00:30.001Z", gap: false },
    { name: "the local first day, before opening", at: "2026-03-04T17:00:00Z", gap: true },
    { name: "the UTC day before, after opening", at: "2026-03-04T23:59:59Z", gap: false },
    { name: "days before", at: "2026-02-20T00:00:00Z", gap: true },
  ])("$name: $gap", ({ at, gap }) => {
    expect(isGapSpend({ openedAt: OPENED_AT }, { direction: "out", occurredAt: at })).toBe(gap);
  });

  it("is never money in, nor anything of a cycle that has not opened", () => {
    const at = "2026-02-20T00:00:00Z";
    expect(isGapSpend({ openedAt: OPENED_AT }, { direction: "in", occurredAt: at })).toBe(false);
    expect(isGapSpend({ openedAt: null }, { direction: "out", occurredAt: at })).toBe(false);
  });
});

const BEFORE = "2026-03-04T17:00:29.999Z";

describe("a late receipt from before the cycle opened", () => {
  it.each<State>(["running", "closing", "closed"])(
    "books a coded transfer to the previous cycle as unplanned (%s)",
    async (state) => {
      const s = await seeded({ state });
      await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE }));
      expect(s.ledger().transactions).toMatchObject([
        {
          cycleId: "prev",
          transactionType: "coded_unplanned",
          reconciliationResult: "unplanned",
          amountVnd: 900_000_000,
        },
      ]);
      expect(s.running()).toEqual([]);
      expect(s.spent()).toBe(0);
      expect(s.listed()).toEqual([]);
      expect(s.types()).toEqual(["txn.recorded"]);
      expect(s.audits("transaction_recorded")).toMatchObject([
        { detail: { cycleId: "prev", bankTransactionRef: "late", beforeOpening: 1 } },
      ]);
      // Visible in the ledger the user sees.
      expect(buildOverview(s.ledger(), NOW, 1000).transactions).toMatchObject([
        { cycleId: "prev", amountVnd: 900_000_000 },
      ]);
    },
  );

  it.each([
    { name: "a coded transfer with no previous cycle", memo: "AN", previous: false },
    { name: "an uncoded payment", memo: "coffee", previous: true },
    { name: "a bank fee", memo: "phi thuong nien", previous: true },
    { name: "a cash withdrawal", memo: "ATM withdrawal", previous: true },
    { name: "a foreign card payment", memo: "shop", previous: true, currency: "USD" },
  ])("keeps $name visible and counts it in no cycle", async ({ memo, previous, currency }) => {
    const s = await seeded({ previous });
    const categories = s.record.categories.length;
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE, memo, currency }));
    expect(s.ledger().transactions).toEqual([]);
    expect(s.ledger().categories).toHaveLength(categories);
    expect(s.spent()).toBe(0);
    expect(s.listed()).toEqual(["receipt:r-late"]);
    expect(s.audits("receipt_held")).toMatchObject([
      { detail: { receiptId: "r-late", bankTransactionRef: "late", amountVnd: 900_000_000 } },
    ]);
    expect(s.types()).toEqual([]);
  });

  it("does not match a planned item of the running cycle", async () => {
    const s = await seeded();
    const category = s.record.categories.find((c) => c.shortCode === "AN")!;
    s.record.plannedItems.push({
      id: "item-1",
      cycleId: s.record.cycle.id,
      weekIndex: 1,
      categoryId: category.id,
      amountVnd: 900_000_000,
      transferCode: "MW-W1-AN",
      status: "planned",
    } as unknown as (typeof s.record.plannedItems)[number]);
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE, memo: "MW-W1-AN" }));
    expect(s.running()).toEqual([]);
    expect(s.ledger().plannedItems[0]!.status).toBe("planned");
    expect(s.listed()).toEqual(["receipt:r-late"]);
  });

  it.each([
    { name: "before the opening", at: BEFORE, overspends: 0 },
    { name: "at the opening (control)", at: OPENED_AT, overspends: 1 },
  ])("overspend at week close for a spend $name: $overspends", async ({ at, overspends }) => {
    const s = await seeded();
    await s.app.onReceiptParsed(receipt({ ref: "late", at }));
    await s.app.onWeekClosed({
      id: "wk1",
      type: "week.closed",
      occurredAt: "2026-03-11T17:00:00.000Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { cycleId: s.record.cycle.id, weekIndexInCycle: 1, firstDay: "2026-03-05" },
    } as unknown as EventEnvelope);
    expect(s.ledger().closedWeeks).toHaveLength(1);
    expect(s.ledger().overspends).toHaveLength(overspends);
    expect(s.types().filter((t) => t === "overspend.detected")).toHaveLength(overspends);
  });

  it.each([true, false])("handles a redelivery once (previous cycle: %s)", async (previous) => {
    const s = await seeded({ previous });
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE }));
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE }));
    expect(s.ledger().transactions).toHaveLength(previous ? 1 : 0);
    expect(s.types()).toHaveLength(previous ? 1 : 0);
    expect(s.audits(previous ? "transaction_recorded" : "receipt_held")).toHaveLength(1);
  });

  it("announces on redelivery after a failed publish, without booking twice", async () => {
    const s = await seeded();
    s.fail.publish = true;
    await expect(s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE }))).rejects.toThrow();
    s.fail.publish = false;
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE }));
    expect(s.ledger().transactions).toHaveLength(1);
    expect(s.types()).toEqual(["txn.recorded"]);
  });

  it("books a receipt held before the cycle opened to the previous cycle once redelivered", async () => {
    const s = await seeded({ state: "awaiting_funds", previous: true, openedAt: null });
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE, memo: "coffee" }));
    s.record.cycle.state = "running";
    s.record.cycle.openedAt = OPENED_AT;
    await s.app.onReceiptParsed(receipt({ ref: "late", at: BEFORE, memo: "coffee" }));
    expect(s.ledger().transactions).toEqual([]);
    expect(s.listed()).toEqual(["receipt:r-late"]);
    expect(s.audits("receipt_held")).toHaveLength(1);
  });

  it.each([OPENED_AT, "2026-03-04T23:00:00.000Z"])(
    "still books spending at or after the opening (%s) in the running cycle",
    async (at) => {
      const s = await seeded();
      await s.app.onReceiptParsed(receipt({ ref: "now", at }));
      expect(s.running()).toHaveLength(1);
      expect(s.listed()).toEqual([]);
    },
  );
});

describe("a late unknown receipt from before the cycle opened", () => {
  it("is kept with its facts, never asked about, and never booked by the deadline", async () => {
    const s = await seeded();
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    expect(s.ledger().anomalies).toEqual([]);
    expect(s.types()).toEqual([]);
    expect(s.listed()).toEqual(["receipt:r-u"]);
    expect(s.audits("receipt_held")).toMatchObject([
      { detail: { receiptId: "r-u", bankTransactionRef: "u", amountVnd: 900_000_000 } },
    ]);
    expect(buildOverview(s.ledger(), NOW, 1000).cycleSpentVnd).toBe(0);
  });

  it("is asked about as usual when it happened at the opening instant", async () => {
    const s = await seeded({ unknownAt: OPENED_AT });
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    expect(s.ledger().anomalies).toHaveLength(1);
  });
});
