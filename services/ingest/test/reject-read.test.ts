import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ConfirmTemplateResponseSchema,
  parseEvent,
  ReceiptViewResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createMailauthVerifier } from "../src/dkim";
import { createApp } from "../src/index";
import {
  confirmTemplateRead,
  handleTemplateReadResult,
  MemoryTemplateStore,
  rejectTemplateRead,
} from "../src/learning";
import { republishOwed } from "../src/outbox";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { MemoryIngestStore } from "../src/store";
import { BANK_ADDRESS, BANK_DOMAIN, buildMail, DEBIT_BODY, testResolver } from "./fixtures";

const NOW = new Date("2026-11-26T04:00:00.000Z");
const USER = "user-1";
const REF = "FT26330ABC123";
const FIELDS = {
  amountVnd: 150000,
  direction: "out",
  currency: "VND",
  reference: REF,
  accountTail: "1234",
  occurredAt: "2026-11-26T10:15:30+07:00",
};

let events: EventEnvelope[];
let store: MemoryIngestStore;
let templates: MemoryTemplateStore;
let deps: PipelineDeps;
let seq = 0;

beforeEach(() => {
  events = [];
  seq = 0;
  store = new MemoryIngestStore();
  templates = new MemoryTemplateStore();
  deps = {
    store,
    verifyDkim: createMailauthVerifier(testResolver),
    users: { resolve: async () => ({ userId: USER, emailConsent: true }) },
    senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
    templates: [],
    learning: { templates },
    publish: async (e) => {
      const parsed = parseEvent(e);
      if (!parsed.success) throw new Error(parsed.error);
      events.push(parsed.data);
    },
    newId: () => `id-${++seq}`,
    settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
  };
});

const send = async (messageId: string, body = DEBIT_BODY) => {
  const out = await processInbound(
    { toAddress: "u-tok123@in.example.test", raw: await buildMail({ messageId, body }) },
    deps,
    NOW,
  );
  if (out.state === "unknown_address") throw new Error("unknown address");
  return out;
};
const modelRead = (receiptId: string) =>
  handleTemplateReadResult(
    deps,
    {
      id: "e-res",
      type: "ai.template_read_result",
      occurredAt: NOW.toISOString(),
      userId: USER,
      schemaVersion: 1,
      payload: { receiptId, fields: FIELDS, confidence: 0.9 },
    } as EventEnvelope,
    NOW,
  );
/** A mail of an unknown layout with a verified model read, waiting for the user. */
async function waiting(): Promise<string> {
  const { receiptId } = await send("m1@bank.test");
  await modelRead(receiptId);
  expect((await store.findById(receiptId))?.llmRead).toBeDefined();
  events.length = 0;
  return receiptId;
}

const app = () =>
  createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    ingest: { ...deps, secret: "s", now: () => NOW },
  });
const decide = async (receiptId: string, payload?: object, user: string | undefined = USER) =>
  app().inject({
    method: "POST",
    url: `/receipts/${receiptId}/confirm-template`,
    headers: user ? { "x-user-id": user } : {},
    ...(payload ? { payload } : {}),
  });

const learned = async (receiptId: string) => {
  const r = await store.findById(receiptId);
  return templates.find(USER, "bank", r?.fingerprint ?? "");
};

describe("the user rejects a model read waiting for confirmation", () => {
  it("is not emitted as parsed, not booked, and no template is learned", async () => {
    const id = await waiting();
    const res = await decide(id, { receiptId: id, accept: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { state: "rejected" } });
    expect(events).toEqual([]);
    const record = await store.findById(id);
    expect(record).toMatchObject({ state: "rejected", rejectReason: "user_rejected" });
    expect(record?.llmRead).toBeUndefined();
    expect(record?.fields).toBeUndefined();
    expect(record?.mail).toBeUndefined();
    expect(record?.steps?.at(-1)).toEqual({
      step: "emit",
      outcome: "rejected_by_user",
      at: NOW.toISOString(),
    });
    expect(await learned(id)).toBeNull();
    expect(await store.findParsedByRef(USER, REF)).toBeNull();
  });

  it("gives budget no facts to book: the receipt read answers 404", async () => {
    const id = await waiting();
    await decide(id, { receiptId: id, accept: false });
    const res = await app().inject({
      method: "GET",
      url: `/receipts/${id}`,
      headers: { "x-user-id": USER },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, error: { code: "ingest.receipt_rejected" } });
  });

  it("cannot be confirmed or read by the model afterwards", async () => {
    const id = await waiting();
    await decide(id, { receiptId: id, accept: false });
    const confirm = await decide(id, { receiptId: id, accept: true });
    expect(confirm.statusCode).toBe(409);
    await modelRead(id);
    expect((await store.findById(id))?.state).toBe("rejected");
    expect(events).toEqual([]);
    expect(await learned(id)).toBeNull();
  });

  it("answers ok when rejected again", async () => {
    const id = await waiting();
    await decide(id, { receiptId: id, accept: false });
    expect((await decide(id, { receiptId: id, accept: false })).statusCode).toBe(200);
    expect(events).toEqual([]);
  });

  it("stays rejected when the same mail is delivered again", async () => {
    const id = await waiting();
    await decide(id, { receiptId: id, accept: false });
    expect((await send("m1@bank.test")).state).toBe("duplicate");
    expect(events).toEqual([]);
  });

  it("drops an event still owed for the receipt", async () => {
    const id = await waiting();
    const record = (await store.findById(id))!;
    await store.save({
      ...record,
      pendingEvent: {
        id: "owed",
        type: "receipt.unknown",
        occurredAt: NOW.toISOString(),
        userId: USER,
        schemaVersion: 1,
        payload: { receiptId: id, templateFingerprint: "f", sender: "bank" },
      } as EventEnvelope,
    });
    await decide(id, { receiptId: id, accept: false });
    await republishOwed(deps);
    expect(events).toEqual([]);
  });

  it("lets only one of a concurrent confirm and reject win", async () => {
    const id = await waiting();
    const results = await Promise.all([
      rejectTemplateRead(deps, USER, id, NOW),
      confirmTemplateRead(deps, USER, id, NOW),
    ]);
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(events).toEqual([]);
    expect(await learned(id)).toBeNull();
  });

  it("cannot undo a receipt that is already booked", async () => {
    const id = await waiting();
    await decide(id, { receiptId: id, accept: true });
    const res = await decide(id, { receiptId: id, accept: false });
    expect(res.statusCode).toBe(409);
    expect((await store.findById(id))?.state).toBe("parsed");
  });

  it("does not let another user reject", async () => {
    const id = await waiting();
    expect((await decide(id, { receiptId: id, accept: false }, "user-2")).statusCode).toBe(404);
    expect((await store.findById(id))?.state).toBe("needs_confirmation");
  });

  it("refuses a receipt without a verified read", async () => {
    const { receiptId } = await send("m1@bank.test");
    const res = await decide(receiptId, { receiptId, accept: false });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("no_verified_read");
  });
});

describe("a decision that is not explicit changes nothing", () => {
  it.each([
    ["no body", () => undefined],
    ["no accept", (id: string) => ({ receiptId: id })],
    ["accept as text", (id: string) => ({ receiptId: id, accept: "false" })],
    ["another receipt id", () => ({ receiptId: "other", accept: true })],
  ])("%s", async (_name, body) => {
    const id = await waiting();
    const res = await decide(id, body(id));
    expect(res.statusCode).toBe(400);
    expect((await store.findById(id))?.state).toBe("needs_confirmation");
    expect(events).toEqual([]);
    expect(await learned(id)).toBeNull();
  });
});

describe("route responses parse with their schemas (B-86)", () => {
  it("parses the receipt read and both answers of the template question", async () => {
    const first = await waiting();
    const view = await app().inject({
      method: "GET",
      url: `/receipts/${first}`,
      headers: { "x-user-id": USER },
    });
    const parsedView = ReceiptViewResponseSchema.parse(view.json());
    expect(parsedView).toMatchObject({ ok: true, data: { state: "needs_confirmation" } });

    const wrong = await decide(first, { receiptId: first, accept: false });
    expect(ConfirmTemplateResponseSchema.parse(wrong.json())).toEqual({
      ok: true,
      data: { state: "rejected" },
    });
    expect(await store.findParsedByRef(USER, REF)).toBeNull();
  });

  it("parses the answer to Correct and remembers the template", async () => {
    const id = await waiting();
    const right = await decide(id, { receiptId: id, accept: true });
    expect(ConfirmTemplateResponseSchema.parse(right.json())).toEqual({
      ok: true,
      data: { state: "parsed" },
    });
    expect(await learned(id)).not.toBeNull();
  });

  it("parses the refusals as error answers", async () => {
    const res = await decide("missing", { receiptId: "missing", accept: true });
    expect(res.statusCode).toBe(404);
    expect(ConfirmTemplateResponseSchema.parse(res.json())).toMatchObject({ ok: false });
  });
});
