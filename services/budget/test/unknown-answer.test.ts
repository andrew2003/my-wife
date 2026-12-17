import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { AnswerUnknownExpenseResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");

const envelope = (type: string, payload: unknown): EventEnvelope =>
  ({
    id: `ev-${type}`,
    type,
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

async function opened() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })(envelope("onboarding.step_completed", { step: "qa_templates", skipped: true }));
  const record = store.get("u1")!;
  record.cycle.state = "running";
  const published: EventEnvelope[] = [];
  const bus = { down: false, failTypes: [] as string[], slow: false };
  const app = await createApp(config, {
    store,
    now: () => NOW,
    publish: async (e) => {
      if (bus.down || bus.failTypes.includes(e.type)) throw new Error("bus down");
      if (bus.slow) await new Promise((resolve) => setTimeout(resolve, 5));
      published.push(e);
    },
    readReceipt: async () => ({
      bankTransactionRef: "ref-1",
      bankAccountHint: "unknown-hint",
      direction: "out",
      amountVnd: 80_000,
      occurredAt: NOW.toISOString(),
      memo: "coffee shop",
      counterparty: null,
    }),
  });
  await app.onReceiptUnknown(envelope("receipt.unknown", { receiptId: "r1" }));
  published.length = 0;
  const anomaly = () => store.get("u1")!.anomalies[0]!;
  const variable = record.categories.filter((c) => c.kind === "variable");
  const fixed = record.categories.find((c) => c.kind !== "variable")!;
  const post = (categoryId: unknown, userId: string | null = "u1", id = anomaly().id) =>
    app.inject({
      method: "POST",
      url: `/budget/anomalies/${id}/category`,
      headers: userId === null ? {} : { "x-user-id": userId },
      payload: { categoryId } as object,
    });
  const chat = (value: string) =>
    app.onReplyReceived(
      envelope("notify.reply_received", {
        questionId: anomaly().questionId,
        sourceService: "budget",
        kind: "budget_category",
        value,
        answeredAt: NOW.toISOString(),
        via: "chat",
      }),
    );
  const ledger = () => {
    const r = store.get("u1")!;
    return structuredClone({ t: r.transactions, a: r.anomalies, audit: r.audit });
  };
  return { store, app, published, bus, anomaly, variable, fixed, post, chat, ledger };
}

describe("POST /budget/anomalies/:id/category", () => {
  it("books the expense in the offered category, with an audit record and events", async () => {
    const s = await opened();
    const category = s.variable[0]!;
    const res = await s.post(category.id);
    expect(res.statusCode).toBe(200);
    const body = AnswerUnknownExpenseResponseSchema.parse(res.json());
    const txn = s.store.get("u1")!.transactions[0]!;
    expect(body).toEqual({
      ok: true,
      data: { anomalyId: s.anomaly().id, categoryId: category.id, transactionId: txn.id },
    });
    expect(txn).toMatchObject({ amountVnd: 80_000, categoryId: category.id });
    expect(s.anomaly().state).toBe("resolved");
    expect(s.ledger().audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["transaction_recorded", "anomaly_resolved"]),
    );
    expect(s.published.map((e) => e.type)).toEqual(["txn.recorded", "anomaly.resolved"]);
  });

  it("books exactly what the chat reply books", async () => {
    const web = await opened();
    const chat = await opened();
    await web.post(web.variable[1]!.id);
    await chat.chat(chat.variable[1]!.id);
    const comparable = (s: Awaited<ReturnType<typeof opened>>) => {
      const t = s.store.get("u1")!.transactions[0]!;
      return { ...t, id: "-", receiptId: t.receiptId, cycleId: "-" };
    };
    const { id: _a, cycleId: _b, categoryId: webCategory, ...webTxn } = comparable(web);
    const { id: _c, cycleId: _d, categoryId: chatCategory, ...chatTxn } = comparable(chat);
    expect(webTxn).toEqual(chatTxn);
    expect(web.variable.findIndex((c) => c.id === webCategory)).toBe(
      chat.variable.findIndex((c) => c.id === chatCategory),
    );
    expect(web.published.map((e) => e.type)).toEqual(chat.published.map((e) => e.type));
  });

  type Opened = Awaited<ReturnType<typeof opened>>;
  const refusals: {
    name: string;
    prepare?: (s: Opened) => unknown;
    request: (s: Opened) => ReturnType<Opened["post"]>;
    status: number;
    code: string;
  }[] = [
    {
      name: "no user id",
      request: (s) => s.post(s.variable[0]!.id, null),
      status: 401,
      code: "unauthorized",
    },
    {
      name: "another user's expense",
      request: (s) => s.post(s.variable[0]!.id, "u2"),
      status: 404,
      code: "budget.anomaly_not_found",
    },
    {
      name: "an expense that does not exist",
      request: (s) => s.post(s.variable[0]!.id, "u1", "nope"),
      status: 404,
      code: "budget.anomaly_not_found",
    },
    {
      name: "already answered by the web",
      prepare: (s) => s.post(s.variable[0]!.id),
      request: (s) => s.post(s.variable[1]!.id),
      status: 409,
      code: "budget.anomaly_already_answered",
    },
    {
      name: "already answered in chat",
      prepare: (s) => s.chat(s.variable[0]!.id),
      request: (s) => s.post(s.variable[1]!.id),
      status: 409,
      code: "budget.anomaly_already_answered",
    },
    {
      name: "its bank transaction is already booked",
      prepare: (s) => {
        const r = s.store.get("u1")!;
        r.transactions.push({
          id: "other",
          bankTransactionRef: "ref-1",
          announced: true,
        } as (typeof r.transactions)[number]);
      },
      request: (s) => s.post(s.variable[0]!.id),
      status: 409,
      code: "budget.anomaly_already_answered",
    },
    {
      name: "a category the service does not offer",
      request: (s) => s.post(s.fixed.id),
      status: 400,
      code: "budget.category_not_offered",
    },
    {
      name: "an unknown category",
      request: (s) => s.post("nope"),
      status: 400,
      code: "budget.category_not_offered",
    },
    {
      name: "no category",
      request: (s) => s.post(undefined),
      status: 400,
      code: "invalid_request",
    },
    {
      name: "a cycle that is no longer running",
      prepare: (s) => {
        s.store.get("u1")!.cycle.state = "closed";
      },
      request: (s) => s.post(s.variable[0]!.id),
      status: 409,
      code: "budget.cycle_not_running",
    },
  ];

  it.each(refusals)("refuses $name and changes nothing", async (row) => {
    const s = await opened();
    await row.prepare?.(s);
    const before = s.ledger();
    s.published.length = 0;
    const res = await row.request(s);
    expect(res.statusCode).toBe(row.status);
    expect(res.json()).toMatchObject({ ok: false, error: { code: row.code } });
    expect(s.ledger()).toEqual(before);
    expect(s.published).toEqual([]);
  });

  it("publishes owed events on the repeat after a failed publish, without booking twice", async () => {
    const s = await opened();
    s.bus.down = true;
    expect((await s.post(s.variable[0]!.id)).statusCode).toBe(500);
    s.bus.down = false;
    const res = await s.post(s.variable[0]!.id);
    expect(res.statusCode).toBe(409);
    expect(s.published.map((e) => e.type)).toEqual(["txn.recorded", "anomaly.resolved"]);
    expect(s.store.get("u1")!.transactions).toHaveLength(1);
  });
});

describe("resolution events owed after a failed publish (#870)", () => {
  const later = new Date("2026-03-05T10:01:00Z");
  const types = (events: EventEnvelope[]) => events.map((e) => e.type);

  const cases = [
    { name: "nothing got out", failTypes: ["txn.recorded", "anomaly.resolved"], sent: [] },
    {
      name: "only the transaction got out",
      failTypes: ["anomaly.resolved"],
      sent: ["txn.recorded"],
    },
  ];

  it.each(cases)("sends the rest once as time passes when $name", async ({ failTypes, sent }) => {
    const s = await opened();
    s.bus.failTypes = failTypes;
    expect((await s.post(s.variable[0]!.id)).statusCode).toBe(500);
    expect(types(s.published)).toEqual(sent);
    const money = s.ledger();

    // Still down: the run does not throw and the events stay owed.
    await s.app.runOwedEventRetry(later);
    s.bus.failTypes = [];
    await s.app.runOwedEventRetry(later);
    await s.app.runOwedEventRetry(later);

    expect(types(s.published)).toEqual(["txn.recorded", "anomaly.resolved"]);
    expect(s.published[1]!.payload).toEqual({
      anomalyId: s.anomaly().id,
      resolution: `category:${s.variable[0]!.id}`,
    });
    expect(s.ledger().t).toHaveLength(1);
    expect(s.ledger().audit).toEqual(money.audit);
  });

  it("sends each event once when two runs overlap", async () => {
    const s = await opened();
    s.bus.down = true;
    await s.post(s.variable[0]!.id);
    s.bus.down = false;
    s.bus.slow = true;
    await Promise.all([s.app.runOwedEventRetry(later), s.app.runOwedEventRetry(later)]);
    expect(types(s.published)).toEqual(["txn.recorded", "anomaly.resolved"]);
  });

  it("sends nothing for an open expense or one already announced", async () => {
    const s = await opened();
    await s.app.runOwedEventRetry(later);
    expect(s.published).toEqual([]);
    await s.post(s.variable[0]!.id);
    s.published.length = 0;
    await s.app.runOwedEventRetry(later);
    expect(s.published).toEqual([]);
  });
});
