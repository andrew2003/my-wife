import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createReceiptReader, createRejectionCheck } from "../src/receipt-reader";
import type { UnknownReceipt } from "../src/unknown-spend";

/**
 * MW-420 (#1020): an open anomaly from a read the user then rejected is never booked, neither by
 * the deadline job nor by a category reply.
 */
const NOW = new Date("2026-03-05T10:00:00Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

const event = (type: string, payload: object): EventEnvelope =>
  ({
    id: `${type}-${JSON.stringify(payload)}`,
    type,
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const unknown = (receiptId: string) =>
  event("receipt.unknown", { receiptId, templateFingerprint: "f", sender: "bank" });

async function wired(opts: { wantCategories?: boolean } = {}) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })(event("onboarding.step_completed", { step: "qa_templates", skipped: true }));
  const record = (await store.find("u1"))!;
  record.cycle.state = "running";
  if (opts.wantCategories === false) {
    for (const c of record.categories) c.priority = "need";
  }

  const rejected = new Set<string>();
  const ingest = { down: false };
  const published: EventEnvelope[] = [];
  const app = await createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => {
      published.push(e);
    },
    readReceipt: async (_u, id): Promise<UnknownReceipt> => ({
      bankTransactionRef: `ref-${id}`,
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 80_000,
      occurredAt: NOW.toISOString(),
      memo: "x",
      counterparty: null,
    }),
    isReceiptRejected: async (_u, id) => {
      if (ingest.down) throw new Error("ingest down");
      return rejected.has(id);
    },
  });
  const get = async () => (await store.find("u1"))!;
  const resolutions = () =>
    published
      .filter((e) => e.type === "anomaly.resolved")
      .map((e) => (e as EventEnvelope<"anomaly.resolved">).payload.resolution);
  const open = async (receiptId: string) => {
    await app.onReceiptUnknown(unknown(receiptId));
    return (await get()).anomalies.find((a) => a.receiptId === receiptId)!;
  };
  const category = async () => (await get()).categories.find((c) => c.kind === "variable")!.id;

  const reply = async (receiptId: string, value?: string) => {
    const anomaly = (await get()).anomalies.find((a) => a.receiptId === receiptId)!;
    await app.onReplyReceived(
      event("notify.reply_received", {
        questionId: anomaly.questionId,
        sourceService: "budget",
        kind: "budget_category",
        value: value ?? (await category()),
        channel: "telegram",
      }),
    );
  };
  const web = async (receiptId: string) => {
    const anomaly = (await get()).anomalies.find((a) => a.receiptId === receiptId)!;
    return app.inject({
      method: "POST",
      url: `/budget/anomalies/${anomaly.id}/category`,
      headers: { "x-user-id": "u1" },
      payload: { categoryId: await category() },
    });
  };
  return { app, rejected, ingest, published, get, resolutions, open, reply, web };
}

type Wired = Awaited<ReturnType<typeof wired>>;

const paths: { name: string; act: (s: Wired) => Promise<unknown> }[] = [
  { name: "the deadline job at the deadline", act: (s) => s.app.runUnknownDeadlines(at(24)) },
  { name: "the deadline job long after", act: (s) => s.app.runUnknownDeadlines(at(1000)) },
  { name: "a chat category reply", act: (s) => s.reply("r1") },
  { name: "a web category answer", act: (s) => s.web("r1") },
];

describe("open anomaly from a rejected read (#1020)", () => {
  it.each(paths)("books nothing and closes it: $name", async ({ act }) => {
    const s = await wired();
    await s.open("r1");
    s.rejected.add("r1");

    await act(s);
    await act(s);

    const record = await s.get();
    expect(record.transactions).toHaveLength(0);
    expect(record.anomalies[0]).toMatchObject({
      state: "resolved",
      closedReason: "receipt_rejected",
      transactionId: null,
      resolvedCategoryId: null,
    });
    expect(record.audit.filter((a) => a.action === "anomaly_closed")).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ reason: "receipt_rejected", amountVnd: 80_000 }),
      }),
    ]);
    expect(s.published.filter((e) => e.type === "txn.recorded")).toHaveLength(0);
    expect(s.resolutions()).toEqual(["closed:receipt_rejected"]);
  });

  it("tells the web that the expense no longer waits for a category", async () => {
    const s = await wired();
    await s.open("r1");
    s.rejected.add("r1");

    const res = await s.web("r1");

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, error: { code: "budget.anomaly_not_found" } });
  });

  it("closes it even when no want category could take the money", async () => {
    const s = await wired({ wantCategories: false });
    await s.open("r1");
    s.rejected.add("r1");

    await s.app.runUnknownDeadlines(at(24));

    expect((await s.get()).anomalies[0]!.closedReason).toBe("receipt_rejected");
  });

  it("still books the other expenses of the same run", async () => {
    const s = await wired();
    await s.open("r1");
    await s.open("r2");
    s.rejected.add("r1");

    await s.app.runUnknownDeadlines(at(24));

    expect((await s.get()).transactions.map((t) => t.receiptId)).toEqual(["r2"]);
  });

  it.each(paths)("books nothing while ingest cannot say: $name", async ({ act }) => {
    const s = await wired();
    await s.open("r1");
    s.ingest.down = true;

    await act(s).catch(() => undefined);

    const record = await s.get();
    expect(record.transactions).toHaveLength(0);
    expect(record.anomalies[0]!.state).toBe("open");
  });

  it.each(paths)("books an expense that was not rejected: $name", async ({ act }) => {
    const s = await wired();
    await s.open("r1");

    await act(s);

    expect((await s.get()).transactions).toHaveLength(1);
  });
});

/**
 * A chat reply is delivered once and notify then treats the question as answered, so the choice
 * made while ingest cannot be asked has to be kept.
 */
describe("a category reply while ingest is down (#1020)", () => {
  /** An offered category that the deadline would not pick by itself. */
  const chosen = async (s: Wired) => {
    const record = await s.get();
    const wants = record.categories.filter((c) => c.priority === "want");
    return record.categories.find((c) => c.kind === "variable" && !wants.slice(0, 1).includes(c))!
      .id;
  };
  const replyWhileDown = async (s: Wired) => {
    await s.open("r1");
    const categoryId = await chosen(s);
    s.ingest.down = true;
    await s.reply("r1", categoryId).catch(() => undefined);
    return categoryId;
  };

  it.each([
    { name: "before the deadline", hours: 1 },
    { name: "after the deadline", hours: 24 },
  ])("books the chosen category once ingest is back, $name", async ({ hours }) => {
    const s = await wired();
    const categoryId = await replyWhileDown(s);
    s.ingest.down = false;

    await s.app.runUnknownDeadlines(at(hours));
    await s.app.runUnknownDeadlines(at(48));

    expect((await s.get()).transactions.map((t) => t.categoryId)).toEqual([categoryId]);
    expect(s.resolutions()).toEqual([`category:${categoryId}`]);
    expect(s.published.filter((e) => e.type === "txn.recorded")).toHaveLength(1);
  });

  it("books nothing while ingest stays down past the deadline", async () => {
    const s = await wired();
    await replyWhileDown(s);

    await s.app.runUnknownDeadlines(at(48));

    expect((await s.get()).transactions).toEqual([]);
    expect((await s.get()).anomalies[0]!.state).toBe("open");
  });

  it("books nothing when the read turns out to be rejected", async () => {
    const s = await wired();
    await replyWhileDown(s);
    s.ingest.down = false;
    s.rejected.add("r1");

    await s.app.runUnknownDeadlines(at(1));

    expect((await s.get()).transactions).toEqual([]);
    expect(s.resolutions()).toEqual(["closed:receipt_rejected"]);
  });

  it("keeps the last choice and records it in the audit trail", async () => {
    const s = await wired();
    const categoryId = await replyWhileDown(s);
    await s.reply("r1", categoryId).catch(() => undefined);

    const record = await s.get();
    expect(record.anomalies[0]!.answeredCategoryId).toBe(categoryId);
    expect(record.audit.filter((a) => a.action === "anomaly_answer_recorded")).toEqual([
      expect.objectContaining({ detail: { anomalyId: record.anomalies[0]!.id, categoryId } }),
    ]);
  });
});

describe("what ingest says about a receipt (#1020)", () => {
  const answering = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const error = (code: string) => ({ ok: false, error: { code } });
  const options = (fetchFn: typeof fetch) => ({ ingestUrl: "http://ingest.test", fetchFn });

  const rows = [
    { name: "rejected by the user", status: 404, body: error("ingest.receipt_rejected"), is: true },
    { name: "has facts", status: 200, body: { ok: true, data: {} }, is: false },
    { name: "not known to ingest", status: 404, body: error("not_found"), is: false },
  ];
  it.each(rows)("$name", async ({ status, body, is }) => {
    const check = createRejectionCheck(options(answering(status, body)));
    await expect(check("u1", "r1")).resolves.toBe(is);
  });

  it.each([
    { name: "a server error", fetchFn: answering(503, error("unavailable")) },
    { name: "a refusal", fetchFn: answering(401, error("unauthorized")) },
    { name: "a route that does not exist", fetchFn: answering(404, { message: "Not Found" }) },
    {
      name: "no answer",
      fetchFn: (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch,
    },
  ])("cannot be told after $name", async ({ fetchFn }) => {
    await expect(createRejectionCheck(options(fetchFn))("u1", "r1")).rejects.toThrow();
  });

  it("reads no facts of a rejected receipt, so its delivery is not retried", async () => {
    const read = createReceiptReader(options(answering(404, error("ingest.receipt_rejected"))));
    await expect(read("u1", "r1")).resolves.toBeUndefined();
  });
});
