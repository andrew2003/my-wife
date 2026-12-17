import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import type { UnknownReceipt } from "../src/unknown-spend";

const NOW = new Date("2026-03-05T10:00:00Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

const event = (type: string, userId: string, payload: object): EventEnvelope =>
  ({
    id: `${type}-${userId}-${JSON.stringify(payload)}`,
    type,
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const unknown = (receiptId: string, userId = "u1") =>
  event("receipt.unknown", userId, { receiptId, templateFingerprint: "f", sender: "bank" });

/** Returns copies, as the PostgreSQL store does, so a stale read cannot go unnoticed. */
class CopyingStore extends MemorySampleBudgetStore {
  override async find(userId: string) {
    return structuredClone(await super.find(userId));
  }
}

async function wired(opts: { amounts?: Record<string, number> } = {}) {
  const store = new CopyingStore();
  const records = () => MemorySampleBudgetStore.prototype.find.bind(store);
  let n = 0;
  for (const userId of ["u1", "u2"]) {
    await createOnboardingHandler({
      sampleAccounts: true,
      store,
      locale: "en",
      now: () => NOW,
      newId: () => `${userId}-id-${++n}`,
      publish: () => undefined,
    })(event("onboarding.step_completed", userId, { step: "qa_templates", skipped: true }));
    (await records()(userId))!.cycle.state = "running";
  }
  const published: EventEnvelope[] = [];
  const down = new Set<string>();
  const app = await createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => {
      if (down.has(`${e.type}:${e.userId}`)) throw new Error("bus down");
      published.push(e);
    },
    readReceipt: async (_u, id): Promise<UnknownReceipt> => ({
      bankTransactionRef: `ref-${id}`,
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: opts.amounts?.[id] ?? 80_000,
      occurredAt: NOW.toISOString(),
      memo: "x",
      counterparty: null,
    }),
  });
  const get = async (userId = "u1") => (await records()(userId))!;
  const resolved = (userId = "u1") =>
    published
      .filter((e) => e.type === "anomaly.resolved" && e.userId === userId)
      .map((e) => (e as EventEnvelope<"anomaly.resolved">).payload.resolution);
  const testRead = async (receiptId: string, userId = "u1") =>
    app.onTestRead(
      event("receipt.test_read", userId, {
        receiptId,
        bankAccountId: (await get(userId)).accounts[0]!.id,
        bankAccountHint: "MAIN",
        sender: "bank",
      }),
    );
  return { store, app, published, down, get, resolved, testRead };
}

describe("unknown-deadline sweep over all users (#1000)", () => {
  const rows = [
    { name: "before the deadline books nothing", runs: [23], booked: 0 },
    { name: "at the deadline books once", runs: [24], booked: 1 },
    { name: "a second run books nothing twice", runs: [24, 25, 48], booked: 1 },
    { name: "a run after downtime catches up", runs: [1000], booked: 1 },
  ];
  it.each(rows)("$name", async ({ runs, booked }) => {
    const s = await wired();
    await s.app.onReceiptUnknown(unknown("r1", "u1"));
    await s.app.onReceiptUnknown(unknown("r2", "u2"));
    for (const hours of runs) await s.app.runUnknownDeadlines(at(hours));
    for (const userId of ["u1", "u2"]) {
      expect((await s.get(userId)).transactions).toHaveLength(booked);
      expect(s.resolved(userId)).toHaveLength(booked);
    }
  });

  it("books once when two runs overlap", async () => {
    const s = await wired();
    await s.app.onReceiptUnknown(unknown("r1"));
    await Promise.all([s.app.runUnknownDeadlines(at(24)), s.app.runUnknownDeadlines(at(24))]);
    expect((await s.get()).transactions).toHaveLength(1);
    expect(s.resolved()).toHaveLength(1);
  });

  it("goes on with other users when one fails, and announces it on a later run", async () => {
    const s = await wired();
    await s.app.onReceiptUnknown(unknown("r1", "u1"));
    await s.app.onReceiptUnknown(unknown("r2", "u2"));
    s.down.add("anomaly.resolved:u1");
    await s.app.runUnknownDeadlines(at(24));
    expect(s.resolved("u1")).toHaveLength(0);
    expect(s.resolved("u2")).toHaveLength(1);
    s.down.clear();
    await s.app.runUnknownDeadlines(at(25));
    expect(s.resolved("u1")).toHaveLength(1);
    expect((await s.get("u1")).transactions).toHaveLength(1);
  });

  it("picks the category of each anomaly from the balances left by the previous one", async () => {
    const probe = await wired();
    const wants = (await probe.get()).categories
      .filter((c) => c.priority === "want")
      .sort((a, b) => (a.wantOrder ?? 99) - (b.wantOrder ?? 99));
    const limit = wants[0]!.cycleLimitVnd;
    const s = await wired({ amounts: { r1: limit, r2: 1 } });
    await s.app.onReceiptUnknown(unknown("r1"));
    await s.app.onReceiptUnknown(unknown("r2"));
    await s.app.runUnknownDeadlines(at(24));
    const names = (await s.get()).transactions.map((t) =>
      t.categoryId === wants[0]!.id ? "first" : "other",
    );
    expect(names).toEqual(["first", "other"]);
  });
});

describe("test check receipts are never booked (#1000)", () => {
  const rows = [
    { name: "test read before the receipt is reported unknown", order: "test_first" },
    { name: "anomaly opened before the test read", order: "anomaly_first" },
  ] as const;

  it.each(rows)("$name", async ({ order }) => {
    const s = await wired();
    if (order === "test_first") await s.testRead("r1");
    await s.app.onReceiptUnknown(unknown("r1"));
    if (order === "anomaly_first") await s.testRead("r1");
    await s.app.runUnknownDeadlines(at(24));
    await s.app.runUnknownDeadlines(at(25));

    const record = await s.get();
    expect(record.transactions).toHaveLength(0);
    expect(record.anomalies.filter((a) => a.state === "open")).toHaveLength(0);
    expect(s.published.filter((e) => e.type === "txn.recorded")).toHaveLength(0);
    expect(s.resolved()).toEqual(order === "test_first" ? [] : ["closed:test_receipt"]);
  });

  it("refuses an answer for a test receipt before the job has closed it", async () => {
    const s = await wired();
    await s.app.onReceiptUnknown(unknown("r1"));
    await s.testRead("r1");
    const record = await s.get();
    await s.app.onReplyReceived(
      event("notify.reply_received", "u1", {
        sourceService: "budget",
        kind: "budget_category",
        questionId: record.anomalies[0]!.questionId,
        value: record.categories.find((c) => c.kind === "variable")!.id,
      }),
    );
    expect((await s.get()).transactions).toHaveLength(0);
  });

  it("still remembers the test receipt when the account was confirmed before", async () => {
    const s = await wired();
    await s.testRead("r0");
    await s.testRead("r1");
    await s.app.onReceiptUnknown(unknown("r1"));
    await s.app.runUnknownDeadlines(at(24));
    expect((await s.get()).transactions).toHaveLength(0);
  });
});
