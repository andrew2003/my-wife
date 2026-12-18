import { beforeEach, describe, expect, it } from "vitest";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import type { IngestDeps } from "../src/app";
import { MemoryBankMailStore } from "../src/bank-mail";
import { MemoryForwardingStore } from "../src/forwarding";
import { MemoryForwardingAddressStore } from "../src/forwarding-address";
import { IdentityUnavailableError } from "../src/identity-client";
import {
  confirmTemplateRead,
  handleTemplateReadMessage,
  handleTemplateReadResult,
} from "../src/learning";
import { republishOwed } from "../src/outbox";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { createRuntimeDeps } from "../src/runtime";
import { MemoryIngestStore } from "../src/store";
import { BANK_ADDRESS, BANK_DOMAIN, buildMail, DEBIT_BODY, testResolver } from "./fixtures";
import { createMailauthVerifier } from "../src/dkim";

const NOW = new Date("2026-11-26T04:00:00.000Z");

const FIELDS = {
  amountVnd: 150000,
  direction: "out",
  currency: "VND",
  reference: "FT26330ABC123",
  accountTail: "1234",
  memo: "MW-C1W1-FOOD-01",
  occurredAt: "2026-11-26T10:15:30+07:00",
};

let events: EventEnvelope[];
let deps: IngestDeps & PipelineDeps;
let values: Record<string, unknown>;
let settingsDown: boolean;
let seq: number;

const json = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 });

/** The real runtime wiring, with identity answering over a fake transport. */
beforeEach(async () => {
  events = [];
  values = {};
  settingsDown = false;
  seq = 0;
  const addresses = new MemoryForwardingAddressStore();
  await addresses.claimToken("user-1", "tok123", NOW);
  const runtime = createRuntimeDeps({
    identityUrl: "http://identity.test",
    fetch: async (url) => {
      if (url.endsWith("/consents/email/check")) return json({ granted: true });
      if (url.endsWith("/sender-map"))
        return json({
          entries: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
        });
      if (settingsDown) return new Response("", { status: 500 });
      return json({ values });
    },
    budgetUrl: "http://budget.test",
    bankMail: new MemoryBankMailStore(),
    addresses,
    forwarding: new MemoryForwardingStore(),
    store: new MemoryIngestStore(),
    publish: async (e) => {
      const parsed = parseEvent(e);
      if (!parsed.success) throw new Error(parsed.error);
      events.push(parsed.data);
    },
    secret: "s",
    mailDomain: "in.example.test",
    verifyDkim: createMailauthVerifier(testResolver),
    now: () => NOW,
  });
  deps = { ...runtime, newId: () => `id-${++seq}` };
});

const count = (type: EventEnvelope["type"]) => events.filter((e) => e.type === type).length;
const bodyWith = (n: number) => DEBIT_BODY.replace("FT26330ABC123", `FT2633000000${n}`);
const broken = (n: number) => bodyWith(n).replace("Debit: 150,000 VND", "Debit: n/a VND");

const send = async (n: number, body = DEBIT_BODY) => {
  const out = await processInbound(
    {
      toAddress: "u-tok123@in.example.test",
      raw: await buildMail({ messageId: `m${n}@bank.test`, body }),
    },
    deps,
    NOW,
  );
  if (out.state === "unknown_address") throw new Error("unknown address");
  return out;
};

const read = (receiptId: string, confidence: number) =>
  handleTemplateReadResult(
    deps,
    {
      type: "ai.template_read_result",
      userId: "user-1",
      payload: { receiptId, fields: FIELDS, confidence },
    } as unknown as EventEnvelope,
    NOW,
  );

/** Mail 1, its model read and, when still waiting, the user's confirmation. */
async function learn(): Promise<void> {
  const first = await send(1);
  await read(first.receiptId, 0.9);
  await confirmTemplateRead(deps, "user-1", first.receiptId, NOW);
}

describe("the user's confidence floor", () => {
  it.each([
    ["default floor accepts 0.75", undefined, 0.75, true],
    ["a stricter floor refuses 0.75", 0.8, 0.75, false],
    ["a looser floor accepts 0.5", 0.4, 0.5, true],
    ["a floor of zero is a value, not absent", 0, 0.01, true],
    ["an invalid stored value falls back to the default", 7, 0.5, false],
  ])("%s", async (_n, floor, confidence, accepted) => {
    if (floor !== undefined) values["ingest.llm_confidence_floor"] = floor;
    const first = await send(1);
    await read(first.receiptId, confidence);
    const record = await deps.store.findById(first.receiptId);
    expect(record?.llmRead !== undefined).toBe(accepted);
    expect(count("receipt.parsed")).toBe(0);
  });
});

describe("the user's template confirmation", () => {
  it.each([
    ["default waits for the user", undefined, 0],
    ["on waits for the user", true, 0],
    ["off books at once", false, 1],
  ])("%s", async (_n, confirm, booked) => {
    if (confirm !== undefined) values["ingest.template_first_confirmation"] = confirm;
    const first = await send(1);
    await read(first.receiptId, 0.9);
    expect(count("receipt.parsed")).toBe(booked);
  });
});

describe("the user's promotion matches", () => {
  it.each([
    ["default of five: four matches do not promote", undefined, 4, 0],
    ["default of five: the fifth promotes", undefined, 5, 1],
    ["one match", 1, 1, 1],
    ["seven: six matches do not promote", 7, 6, 0],
  ])("%s", async (_n, setting, matches, promoted) => {
    if (setting !== undefined) values["ingest.template_promotion_matches"] = setting;
    await learn();
    for (let i = 1; i <= matches; i++) await send(10 + i, bodyWith(i));
    expect(count("template.promoted")).toBe(promoted);
  });
});

describe("the user's demotion failures", () => {
  it.each([
    ["default of one demotes at once", undefined, 1, 1],
    ["three: two failures keep trust", 3, 2, 0],
    ["three: the third demotes", 3, 3, 1],
  ])("%s", async (_n, setting, failures, demoted) => {
    values["ingest.template_promotion_matches"] = 1;
    if (setting !== undefined) values["ingest.template_demotion_failures"] = setting;
    await learn();
    await send(2, bodyWith(2));
    for (let i = 1; i <= failures; i++) await send(10 + i, broken(2 + i));
    expect(count("template.demoted")).toBe(demoted);
  });
});

describe("identity cannot give the settings", () => {
  it("books nothing on a model read instead of assuming the defaults", async () => {
    const first = await send(1);
    settingsDown = true;
    await expect(read(first.receiptId, 0.9)).rejects.toThrow(IdentityUnavailableError);
    const record = await deps.store.findById(first.receiptId);
    expect(record?.llmRead).toBeUndefined();
    expect(count("receipt.parsed")).toBe(0);
  });

  it("refuses the delivery before anything is written, so it can be tried again", async () => {
    await learn();
    const archived: string[] = [];
    const save = deps.store.saveRawMail.bind(deps.store);
    deps.store.saveRawMail = async (mail) => {
      archived.push(mail.receiptId);
      return save(mail);
    };
    const holdOnly = deps.users.resolve;
    deps.users = {
      resolve: async (t) => {
        const user = await holdOnly(t);
        settingsDown = true;
        return user;
      },
    };
    await expect(send(2, bodyWith(2))).rejects.toThrow(IdentityUnavailableError);
    expect(archived).toEqual([]);
    deps.users = { resolve: holdOnly };
    settingsDown = false;
    expect((await send(2, bodyWith(2))).state).toBe("parsed");
  });
});

describe("a model template read while identity cannot answer", () => {
  const message = (receiptId: string) => ({
    name: "ai.template_read_result",
    payload: { receiptId, fields: FIELDS, confidence: 0.9 },
  });

  it("is deferred, logged by receipt id only, and applied once identity recovers", async () => {
    const first = await send(1);
    const requested = count("template.read_requested");
    const logged: unknown[] = [];
    settingsDown = true;
    await handleTemplateReadMessage(deps, message(first.receiptId), NOW, (info) =>
      logged.push(info),
    );
    expect(logged).toEqual([{ receiptId: first.receiptId }]);
    expect(JSON.stringify(logged)).not.toContain("Debit");
    expect((await deps.store.findById(first.receiptId))?.llmRead).toBeUndefined();

    // Identity is still down: the read is owed, not lost.
    await republishOwed(deps);
    expect(count("template.read_requested")).toBe(requested + 1);

    settingsDown = false;
    await handleTemplateReadMessage(deps, message(first.receiptId), NOW);
    expect((await deps.store.findById(first.receiptId))?.llmRead).toBeDefined();
  });

  it("keeps the read owed until it is published, without a new mail", async () => {
    const first = await send(1);
    const requested = count("template.read_requested");
    settingsDown = true;
    deps.publish = async () => {
      throw new Error("nats down");
    };
    await handleTemplateReadMessage(deps, message(first.receiptId), NOW);
    const owed = (await deps.store.listPendingEvents()).filter(
      (p) => p.event.type === "template.read_requested",
    );
    expect(owed.map((p) => p.receiptId)).toEqual([first.receiptId]);
    expect(count("template.read_requested")).toBe(requested);
  });
});
