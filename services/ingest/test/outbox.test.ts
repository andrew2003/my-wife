import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createMailauthVerifier } from "../src/dkim";
import {
  confirmTemplateRead,
  handleTemplateReadResult,
  MemoryTemplateStore,
} from "../src/learning";
import { republishOwed, startOwedRetry } from "../src/outbox";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { MemoryIngestStore } from "../src/store";
import { BASIC_BANK_TEMPLATE, fingerprintTemplate } from "../src/templates";
import {
  BANK_ADDRESS,
  BANK_DOMAIN,
  buildMail,
  DEBIT_BODY,
  SUBJECT,
  testResolver,
} from "./fixtures";

const NOW = new Date("2026-11-26T04:00:00.000Z");
const TO = "u-tok123@in.example.test";

/** What a correct model read of DEBIT_BODY looks like. */
const GOOD_FIELDS = {
  amountVnd: 150000,
  direction: "out",
  currency: "VND",
  reference: "FT26330ABC123",
  accountTail: "1234",
  memo: "MW-C1W1-FOOD-01",
  occurredAt: "2026-11-26T10:15:30+07:00",
};

let sent: EventEnvelope[];
let broken: boolean;
let store: MemoryIngestStore;
let seq = 0;

const publish = async (e: EventEnvelope) => {
  if (broken) throw new Error("bus down");
  const parsed = parseEvent(e);
  if (!parsed.success) throw new Error(parsed.error);
  sent.push(parsed.data);
};

/** A new set of dependencies over the same store is the service after a restart. */
const service = (over: Partial<PipelineDeps> = {}): PipelineDeps => ({
  store,
  verifyDkim: createMailauthVerifier(testResolver),
  users: { resolve: async () => ({ userId: "user-1", emailConsent: true }) },
  senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
  templates: [
    {
      ...BASIC_BANK_TEMPLATE,
      senderKey: "bank",
      fingerprint: fingerprintTemplate({
        sender: BANK_ADDRESS,
        subject: SUBJECT,
        body: DEBIT_BODY,
      }),
    },
  ],
  publish,
  newId: () => `id-${++seq}`,
  settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
  ...over,
});

beforeEach(() => {
  sent = [];
  broken = false;
  seq = 0;
  store = new MemoryIngestStore();
});

const run = async (deps: PipelineDeps, messageId = "m1@bank.test") =>
  processInbound({ toAddress: TO, raw: await buildMail({ messageId }) }, deps, NOW);
const types = () => sent.map((e) => e.type);

/** The first delivery: the receipt is saved, publishing fails. */
async function failedFirstDelivery() {
  broken = true;
  await expect(run(service())).rejects.toThrow("bus down");
  broken = false;
  expect(sent).toEqual([]);
}

describe("receipt.parsed owed after a failed publish", () => {
  it.each([
    ["the same mail", "m1@bank.test"],
    ["another mail with the same bank reference", "m2@bank.test"],
  ])("is published once when %s is delivered again", async (_name, messageId) => {
    await failedFirstDelivery();
    expect(await run(service(), messageId)).toMatchObject({ state: "duplicate" });
    expect(await run(service(), messageId)).toMatchObject({ state: "duplicate" });
    expect(await run(service())).toMatchObject({ state: "duplicate" });
    await republishOwed(service());
    expect(types()).toEqual(["receipt.parsed"]);
    expect(sent[0]).toMatchObject({
      userId: "user-1",
      occurredAt: NOW.toISOString(),
      payload: { amountVnd: 150000, bankTransactionRef: "FT26330ABC123" },
    });
  });

  it("is published once after a restart, with no redelivery", async () => {
    await failedFirstDelivery();
    expect(await republishOwed(service())).toEqual({ published: 1, failed: 0 });
    expect(await republishOwed(service())).toEqual({ published: 0, failed: 0 });
    await run(service());
    expect(types()).toEqual(["receipt.parsed"]);
  });

  it("stays owed while publishing keeps failing", async () => {
    await failedFirstDelivery();
    broken = true;
    const errors: unknown[] = [];
    expect(await republishOwed(service(), (err) => errors.push(err))).toEqual({
      published: 0,
      failed: 1,
    });
    expect(errors).toHaveLength(1);
    await expect(run(service())).rejects.toThrow("bus down");
    broken = false;
    await republishOwed(service());
    expect(types()).toEqual(["receipt.parsed"]);
  });

  it("leaves nothing owed after a publish that worked", async () => {
    await run(service());
    await run(service());
    await republishOwed(service());
    expect(types()).toEqual(["receipt.parsed"]);
  });

  it("is retried by the running service one tick after a restart", async () => {
    await failedFirstDelivery();
    vi.useFakeTimers();
    try {
      const stop = startOwedRetry(service(), 60_000, () => undefined);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(types()).toEqual(["receipt.parsed"]);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hold up the other owed events when one cannot be published", async () => {
    broken = true;
    await expect(run(service())).rejects.toThrow();
    const otherBody = DEBIT_BODY.replace("FT26330ABC123", "FT26330ABC999");
    const raw = await buildMail({ messageId: "m9@bank.test", body: otherBody });
    await expect(processInbound({ toAddress: TO, raw }, service(), NOW)).rejects.toThrow();
    broken = false;
    let calls = 0;
    const flaky = service({
      publish: async (e) => {
        if (++calls === 1) throw new Error("bus down");
        await publish(e);
      },
    });
    expect(await republishOwed(flaky)).toEqual({ published: 1, failed: 1 });
  });
});

describe("events of a model read owed after a failed publish", () => {
  const learning = () => {
    const templates = new MemoryTemplateStore();
    return () => service({ templates: [], learning: { templates } });
  };
  const result = (receiptId: string, fields: Record<string, unknown> | null) =>
    ({
      id: "e-res",
      type: "ai.template_read_result",
      occurredAt: NOW.toISOString(),
      userId: "user-1",
      schemaVersion: 1,
      payload: { receiptId, fields, confidence: 0.9 },
    }) as EventEnvelope;
  const unknownMail = async (deps: PipelineDeps) => {
    const out = await run(deps);
    if (out.state === "unknown_address") throw new Error("unknown address");
    sent = [];
    return out.receiptId;
  };

  it.each(["confirmed again", "republished after a restart"])(
    "publishes the confirmed receipt once when it is %s",
    async (how) => {
      const next = learning();
      const id = await unknownMail(next());
      await handleTemplateReadResult(next(), result(id, GOOD_FIELDS), NOW);
      broken = true;
      await expect(confirmTemplateRead(next(), "user-1", id, NOW)).rejects.toThrow("bus down");
      broken = false;
      if (how === "confirmed again") {
        expect(await confirmTemplateRead(next(), "user-1", id, NOW)).toEqual({ ok: true });
      }
      await republishOwed(next());
      expect(await run(next())).toMatchObject({ state: "duplicate" });
      expect(types()).toEqual(["receipt.parsed"]);
      expect(sent[0]).toMatchObject({ payload: { receiptId: id, source: "llm" } });
    },
  );

  it("never confirms another user's receipt", async () => {
    const next = learning();
    const id = await unknownMail(next());
    await handleTemplateReadResult(next(), result(id, GOOD_FIELDS), NOW);
    broken = true;
    await expect(confirmTemplateRead(next(), "user-1", id, NOW)).rejects.toThrow();
    broken = false;
    expect(await confirmTemplateRead(next(), "user-2", id, NOW)).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(sent).toEqual([]);
  });

  it.each([
    ["receipt.unknown", 1],
    ["receipt.failed", 2],
  ] as const)("republishes %s of a read that failed verification", async (type, attempts) => {
    const next = learning();
    const id = await unknownMail(next());
    const bad = result(id, { ...GOOD_FIELDS, amountVnd: 151000 });
    for (let i = 1; i < attempts; i++) await handleTemplateReadResult(next(), bad, NOW);
    sent = [];
    broken = true;
    await expect(handleTemplateReadResult(next(), bad, NOW)).rejects.toThrow("bus down");
    broken = false;
    await republishOwed(next());
    expect(types()).toEqual([type]);
  });
});
