/**
 * An uncategorised cash withdrawal or foreign card payment is asked about when it is recorded, and
 * the user can set its category before the deadline books it (MW-454, spec 10 section 5).
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const START = new Date("2026-03-02T03:00:00Z");
const READ_AT = "2026-03-04T05:00:00Z";
const HOUR_MS = 3_600_000;
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: START.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const KINDS = {
  cash_withdrawal: { memo: "ATM RUT TIEN", currency: "VND" },
  foreign_card: { memo: "GOOGLE*YouTube", currency: "USD" },
} as const;
type Kind = keyof typeof KINDS;
const BOTH = Object.keys(KINDS) as Kind[];

const mail = (kind: Kind, amountVnd: number) =>
  event("receipt.parsed", `ev-${kind}`, {
    receiptId: `r-${kind}`,
    bankTransactionRef: kind,
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd,
    counterparty: "SHOP",
    occurredAt: READ_AT,
    source: "email",
    fxProvisional: false,
    ...KINDS[kind],
  });

const settings: Partial<Record<SettingKey, unknown>> = {
  "budget.cash_allocation_deadline_hours": 24,
  "budget.unknown_deadline_hours": 24,
};

async function setup() {
  let n = 0;
  const published: EventEnvelope[] = [];
  const clock = { at: new Date(READ_AT) };
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const app = await createApp(config, {
    store,
    now: () => clock.at,
    publish: async (e) => void published.push(e),
    readSettings: async () => settings,
  });
  const r = (await store.find("u1"))!;
  r.cycle.state = "running";
  r.cycle.firstDay = "2026-03-02";
  r.cycle.weeks = 4;
  r.cycle.openedAt = START.toISOString();
  r.plan = undefined;
  return { store, published, clock, app, r };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const asks = (s: Setup) => s.published.filter((e) => e.type === "ask.budget_category");
const reply = (questionId: string, value: string, kind = "budget_category") =>
  event("notify.reply_received", `reply-${questionId}-${value}`, {
    questionId,
    sourceService: "budget",
    kind,
    value,
    answeredAt: READ_AT,
    via: "chat",
  });

describe("a cash or foreign card purchase without a category", () => {
  it.each(BOTH)("%s: the user is asked when it is recorded", async (kind) => {
    const s = await setup();
    await s.app.onReceiptParsed(mail(kind, 300_000));
    const txn = s.r.transactions[0]!;
    expect(txn.categoryId).toBeNull();
    expect(asks(s)).toHaveLength(1);
    const payload = asks(s)[0]!.payload as {
      questionId: string;
      kind: string;
      subjectRef: string;
      expiresAt: string;
      options: { value: string }[];
      params: Record<string, unknown>;
    };
    expect(payload).toMatchObject({
      kind: "budget_category",
      subjectRef: `transaction:${txn.id}`,
      expiresAt: new Date(Date.parse(READ_AT) + 24 * HOUR_MS).toISOString(),
      params: { amountVnd: 300_000, transactionId: txn.id },
    });
    // Only the categories an expense can be booked to are offered.
    const variable = s.r.categories.filter((c) => c.kind === "variable").map((c) => c.id);
    expect(payload.options.map((o) => o.value)).toEqual(variable);
  });

  it.each(BOTH)("%s: a redelivery does not ask again", async (kind) => {
    const s = await setup();
    await s.app.onReceiptParsed(mail(kind, 300_000));
    await s.app.onReceiptParsed(mail(kind, 300_000));
    expect(asks(s)).toHaveLength(1);
  });

  it.each(BOTH)("%s: the chat answer sets its category before the deadline", async (kind) => {
    const s = await setup();
    await s.app.onReceiptParsed(mail(kind, 300_000));
    const questionId = (asks(s)[0]!.payload as { questionId: string }).questionId;
    const target = s.r.categories.find((c) => c.kind === "variable")!;
    await s.app.onReplyReceived(reply(questionId, target.id));
    expect(s.r.transactions[0]!.categoryId).toBe(target.id);
    expect(s.r.audit.filter((a) => a.action === "transaction_reclassified")).toHaveLength(1);

    // The deadline finds nothing left to book.
    await s.app.runUnknownDeadlines(new Date(Date.parse(READ_AT) + 48 * HOUR_MS));
    expect(s.r.transactions[0]!.categoryId).toBe(target.id);
    expect(s.r.audit.filter((a) => a.action === "transaction_allocated_by_deadline")).toEqual([]);
  });

  it.each(BOTH)("%s: the web route sets its category too", async (kind) => {
    const s = await setup();
    await s.app.onReceiptParsed(mail(kind, 300_000));
    const target = s.r.categories.find((c) => c.kind === "variable")!;
    const res = await s.app.inject({
      method: "POST",
      url: `/budget/transactions/${s.r.transactions[0]!.id}/category`,
      headers: { "x-user-id": "u1" },
      payload: { categoryId: target.id },
    });
    expect(res.statusCode).toBe(200);
    expect(s.r.transactions[0]!.categoryId).toBe(target.id);
  });

  it.each(BOTH)("%s: an answer with a category that was not offered is ignored", async (kind) => {
    const s = await setup();
    await s.app.onReceiptParsed(mail(kind, 300_000));
    const questionId = (asks(s)[0]!.payload as { questionId: string }).questionId;
    const fixed = s.r.categories.find((c) => c.kind !== "variable")!;
    await s.app.onReplyReceived(reply(questionId, fixed.id));
    await s.app.onReplyReceived(reply(questionId, "no-such-category"));
    expect(s.r.transactions[0]!.categoryId).toBeNull();
  });

  it.each(BOTH)("%s: a late answer does not undo the deadline booking", async (kind) => {
    const s = await setup();
    await s.app.onReceiptParsed(mail(kind, 300_000));
    const questionId = (asks(s)[0]!.payload as { questionId: string }).questionId;
    await s.app.runUnknownDeadlines(new Date(Date.parse(READ_AT) + 48 * HOUR_MS));
    const booked = s.r.transactions[0]!.categoryId;
    expect(booked).not.toBeNull();
    const other = s.r.categories.find((c) => c.kind === "variable" && c.id !== booked)!;
    await s.app.onReplyReceived(reply(questionId, other.id));
    expect(s.r.transactions[0]!.categoryId).toBe(booked);
  });
});
