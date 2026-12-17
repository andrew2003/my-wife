/**
 * A receipt delivered while the cycle is not running is booked when the rules allow, and
 * otherwise kept in the ledger record and listed for the user (MW-405, #995).
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { buildFundRequests } from "../src/approval";
import { requireBudget } from "../src/held-receipts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { buildOverview } from "../src/overview";
import type { UnknownReceipt } from "../src/unknown-spend";

const NOW = new Date("2026-03-05T10:00:00Z");

type State = "draft" | "awaiting_funds" | "running" | "closing" | "closed";

interface R {
  ref: string;
  amount?: number;
  direction?: "in" | "out";
  hint?: string;
  memo?: string;
  counterparty?: string | null;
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
      amountVnd: o.amount ?? 80_000,
      currency: "VND",
      counterparty: o.counterparty === undefined ? null : o.counterparty,
      memo: o.memo ?? "coffee",
      occurredAt: NOW.toISOString(),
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

async function seeded(state: State, readReceipt?: () => Promise<UnknownReceipt | undefined>) {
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
  const published: EventEnvelope[] = [];
  const fail = { on: undefined as ((e: EventEnvelope) => boolean) | undefined };
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => {
      if (fail.on?.(e)) throw new Error("bus down");
      published.push(e);
    },
    ...(readReceipt ? { readReceipt: async () => readReceipt() } : {}),
  });
  const listed = () => buildOverview(store.get("u1")!, NOW, 1000).anomalies;
  const listedRefs = () => listed().map((a) => a.subjectRef);
  const held = () => store.get("u1")!.audit.filter((a) => a.action === "receipt_held");
  return { store, record, app, published, fail, listed, listedRefs, held };
}

describe("a late receipt outside a running cycle is kept for the user", () => {
  const table: { state: State; direction: "in" | "out"; memo: string }[] = [
    { state: "draft", direction: "out", memo: "coffee" },
    { state: "draft", direction: "in", memo: "gift" },
    { state: "draft", direction: "out", memo: "AN" },
    { state: "awaiting_funds", direction: "out", memo: "coffee" },
    { state: "awaiting_funds", direction: "in", memo: "gift" },
    // No previous cycle: the first cycle cannot take a coded transfer before it opens.
    { state: "awaiting_funds", direction: "out", memo: "AN" },
    { state: "closing", direction: "out", memo: "AN" },
    { state: "closing", direction: "in", memo: "gift" },
    { state: "closed", direction: "out", memo: "AN" },
    { state: "closed", direction: "out", memo: "coffee" },
    { state: "closed", direction: "in", memo: "gift" },
    { state: "closed", direction: "out", memo: "MW-DC-MAIN-SAVE" },
  ];

  it.each(table)("$state, $direction, memo $memo", async ({ state, direction, memo }) => {
    const s = await seeded(state);
    await s.app.onReceiptParsed(receipt({ ref: "late", direction, memo }));
    const record = s.store.get("u1")!;
    expect(record.transactions).toEqual([]);
    expect(s.listed()).toEqual([
      { id: "held-r-late", kind: "unknown_receipt", subjectRef: "receipt:r-late" },
    ]);
    expect(record.heldReceipts).toMatchObject([
      {
        receiptId: "r-late",
        cycleState: state,
        cycleId: record.cycle.id,
        facts: { bankTransactionRef: "late", amountVnd: 80_000, direction, memo },
      },
    ]);
    expect(s.held()).toMatchObject([
      { detail: { receiptId: "r-late", bankTransactionRef: "late", amountVnd: 80_000 } },
    ]);
  });

  it("keeps a redelivered receipt once", async () => {
    const s = await seeded("closed");
    await s.app.onReceiptParsed(receipt({ ref: "late" }));
    await s.app.onReceiptParsed(receipt({ ref: "late" }));
    expect(s.listed()).toHaveLength(1);
    expect(s.held()).toHaveLength(1);
  });

  it("books a coded transfer to the previous cycle instead, while funds are awaited", async () => {
    const s = await seeded("awaiting_funds");
    const category = s.record.categories.find((c) => c.shortCode === "AN")!;
    s.record.previousCycle = {
      id: "prev",
      state: "closed",
      categories: [{ id: category.id, shortCode: "AN" }],
    };
    await s.app.onReceiptParsed(receipt({ ref: "late", memo: "AN" }));
    expect(s.store.get("u1")!.transactions).toMatchObject([{ cycleId: "prev" }]);
    expect(s.listed()).toEqual([]);
  });

  it("does not list a receipt that funds an account", async () => {
    const s = await seeded("awaiting_funds");
    const spending = s.record.accounts.find((a) => a.kind === "spending")!;
    const request = buildFundRequests({
      sequence: s.record.cycle.sequence,
      accounts: s.record.accounts,
      categories: s.record.categories,
    }).find((t) => t.bankAccountId === spending.id)!;
    await s.app.onReceiptParsed(
      receipt({
        ref: "fund",
        hint: spending.code,
        direction: "in",
        memo: request.memo,
        amount: request.requiredVnd,
      }),
    );
    expect(s.store.get("u1")!.fundings).toHaveLength(1);
    expect(s.listed()).toEqual([]);
  });

  it("stops listing a sending leg once its funding arrives", async () => {
    const s = await seeded("awaiting_funds");
    const spending = s.record.accounts.find((a) => a.kind === "spending")!;
    const source = s.record.accounts.find((a) => a.id !== spending.id)!;
    const request = buildFundRequests({
      sequence: s.record.cycle.sequence,
      accounts: s.record.accounts,
      categories: s.record.categories,
    }).find((t) => t.bankAccountId === spending.id)!;
    const amount = request.requiredVnd;
    await s.app.onReceiptParsed(receipt({ ref: "leg", hint: source.code, amount, memo: "move" }));
    expect(s.listedRefs()).toEqual(["receipt:r-leg"]);
    await s.app.onReceiptParsed(
      receipt({ ref: "fund", hint: spending.code, direction: "in", memo: request.memo, amount }),
    );
    expect(s.listed()).toEqual([]);
  });

  it("keeps a receipt the store refuses because the cycle closed during delivery", async () => {
    const s = await seeded("running");
    s.store.recordTransaction = async () => {
      s.store.get("u1")!.cycle.state = "closing";
      return "not_running";
    };
    await s.app.onReceiptParsed(receipt({ ref: "race", memo: "AN" }));
    expect(s.listedRefs()).toEqual(["receipt:r-race"]);
  });

  it("is not acknowledged when the user has no budget yet", async () => {
    const s = await seeded("draft");
    const delivered: EventEnvelope[] = [];
    const durable = requireBudget(s.store, async (e) => void delivered.push(e));
    await expect(durable({ ...receipt({ ref: "early" }), userId: "nobody" })).rejects.toThrow();
    expect(delivered).toEqual([]);
    await durable(receipt({ ref: "known" }));
    expect(delivered).toHaveLength(1);
  });
});

describe("a late unknown receipt is kept for the user", () => {
  it.each<State>(["draft", "awaiting_funds", "closing", "closed"])("%s", async (state) => {
    const s = await seeded(state);
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    expect(s.listed()).toEqual([
      { id: "held-r-u", kind: "unknown_receipt", subjectRef: "receipt:r-u" },
    ]);
    expect(s.held()).toHaveLength(1);
    expect(s.published).toEqual([]);
  });

  it("keeps the facts when receipt.parsed follows for the same receipt", async () => {
    const s = await seeded("closed");
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    await s.app.onReceiptParsed(receipt({ ref: "u" }));
    await s.app.onReceiptParsed(receipt({ ref: "u" }));
    expect(s.listed()).toHaveLength(1);
    expect(s.store.get("u1")!.heldReceipts).toMatchObject([
      { receiptId: "r-u", facts: { bankTransactionRef: "u", amountVnd: 80_000 } },
    ]);
    // One audit record for keeping it, one for adding the facts.
    expect(s.held()).toHaveLength(2);
    expect(s.held()[1]).toMatchObject({ detail: { bankTransactionRef: "u", amountVnd: 80_000 } });
  });

  it("stops listing it once the same receipt is booked", async () => {
    const s = await seeded("closed");
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    s.store.get("u1")!.cycle.state = "running";
    await s.app.onReceiptParsed(receipt({ ref: "u", memo: "AN" }));
    expect(s.store.get("u1")!.transactions).toHaveLength(1);
    expect(s.listed()).toEqual([]);
  });

  it("keeps it when the cycle closes while the anomaly is being opened", async () => {
    const s = await seeded("running", async () => ({
      bankTransactionRef: "u",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 80_000,
      occurredAt: NOW.toISOString(),
      memo: "coffee",
      counterparty: null,
    }));
    s.store.openAnomaly = async () => {
      s.store.get("u1")!.cycle.state = "closing";
      return "not_running";
    };
    await s.app.onReceiptUnknown(unknownEvent("r-u"));
    expect(s.listedRefs()).toEqual(["receipt:r-u"]);
  });
});

describe("a retried delivery sends what is still owed", () => {
  const legs = async () => {
    const s = await seeded("running");
    const [a, b] = s.record.accounts;
    const out = receipt({ ref: "out", hint: a!.code, amount: 500_000, memo: "move" });
    const inn = receipt({
      ref: "in",
      hint: b!.code,
      amount: 500_000,
      direction: "in",
      memo: "move",
    });
    await s.app.onReceiptParsed(out);
    return { s, inn };
  };
  const recorded = (published: EventEnvelope[]) =>
    published
      .filter((e) => e.type === "txn.recorded")
      .map((e) => (e as EventEnvelope<"txn.recorded">).payload.direction)
      .sort();

  it.each([
    { name: "both legs fail", failing: "out" as const },
    { name: "only the second leg fails", failing: "in" as const },
  ])("announces both legs of an internal transfer: $name", async ({ failing }) => {
    const { s, inn } = await legs();
    s.fail.on = (e) =>
      e.type === "txn.recorded" &&
      (e as EventEnvelope<"txn.recorded">).payload.direction === failing;
    await expect(s.app.onReceiptParsed(inn)).rejects.toThrow("bus down");
    s.fail.on = undefined;
    await s.app.onReceiptParsed(inn);
    expect(recorded(s.published)).toEqual(["in", "out"]);
    expect(s.store.get("u1")!.transactions.every((t) => t.announced)).toBe(true);
    expect(s.store.get("u1")!.transactions).toHaveLength(2);
  });

  it("announces both legs even when the cycle closed before the retry", async () => {
    const { s, inn } = await legs();
    s.fail.on = () => true;
    await expect(s.app.onReceiptParsed(inn)).rejects.toThrow("bus down");
    s.fail.on = undefined;
    s.store.get("u1")!.cycle.state = "closing";
    await s.app.onReceiptParsed(inn);
    expect(recorded(s.published)).toEqual(["in", "out"]);
    expect(s.listed()).toEqual([]);
  });

  it("announces a coded transfer booked before the cycle closed", async () => {
    const s = await seeded("running");
    s.fail.on = () => true;
    const event = receipt({ ref: "coded", memo: "AN" });
    await expect(s.app.onReceiptParsed(event)).rejects.toThrow("bus down");
    s.fail.on = undefined;
    s.store.get("u1")!.cycle.state = "closed";
    await s.app.onReceiptParsed(event);
    expect(recorded(s.published)).toEqual(["out"]);
    expect(s.listed()).toEqual([]);
  });
});
