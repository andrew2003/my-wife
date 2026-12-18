import { beforeEach, describe, expect, it } from "vitest";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { MemoryBankMailStore, saveBankMailSetting, startTest } from "../src/bank-mail";
import { createMailauthVerifier } from "../src/dkim";
import {
  confirmTemplateRead,
  handleTemplateReadMessage,
  MemoryTemplateStore,
} from "../src/learning";
import { republishOwed } from "../src/outbox";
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

const START = new Date("2026-11-26T03:50:00.000Z");
const NOW = new Date("2026-11-26T04:00:00.000Z");
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const REF = "FT26330ABC123";

const READ = {
  amountVnd: 150000,
  reference: REF,
  occurredAt: "2026-11-26T10:15:30+07:00",
  accountTail: "1234",
  direction: "out",
};

const senderMap = [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }];
const account = { id: "acc-1", bankBin: "970400", accountNumberMasked: "******1234" };
const knownLayout = {
  ...BASIC_BANK_TEMPLATE,
  senderKey: "bank",
  fingerprint: fingerprintTemplate({ sender: BANK_ADDRESS, subject: SUBJECT, body: DEBIT_BODY }),
};

let events: EventEnvelope[];
let bankMail: MemoryBankMailStore;
let deps: PipelineDeps;
let seq = 0;

beforeEach(async () => {
  events = [];
  seq = 0;
  bankMail = new MemoryBankMailStore();
  deps = {
    store: new MemoryIngestStore(),
    verifyDkim: createMailauthVerifier(testResolver),
    users: { resolve: async () => ({ userId: "user-1", emailConsent: true }) },
    senderMap,
    templates: [],
    learning: { templates: new MemoryTemplateStore() },
    publish: async (e) => {
      const parsed = parseEvent(e);
      if (!parsed.success) throw new Error(parsed.error);
      events.push(parsed.data);
    },
    newId: () => `id-${++seq}`,
    settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
    bankMail,
  };
  await saveBankMailSetting(bankMail, senderMap, {
    userId: "user-1",
    account,
    senderAddress: BANK_ADDRESS,
    expectMail: true,
  });
  await startTest(bankMail, "user-1", account, START);
});

const types = () => events.map((e) => e.type);
/** Everything that could book a transaction or ask the user about one. */
const bookedOrAsked = () =>
  events.filter((e) => e.type === "receipt.parsed" || e.type === "receipt.unknown");

const mail = (messageId = "first@bank.test", body = DEBIT_BODY) => buildMail({ body, messageId });

const deliver = async (raw: Buffer, at = NOW) => {
  const out = await processInbound({ toAddress: "u-tok123@in.example.test", raw }, deps, at);
  if (out.state === "unknown_address") throw new Error("unknown address");
  return out;
};

const read = (receiptId: string, fields: Record<string, unknown> = READ) =>
  handleTemplateReadMessage(
    deps,
    { name: "ai.template_read_result", payload: { receiptId, fields, confidence: 0.99 } },
    minutes(NOW, 1),
  );

const stateOf = async (id: string) => (await deps.store.findById(id))?.state;

describe("a redelivered test transaction mail of a known layout", () => {
  beforeEach(async () => {
    deps.templates = [knownLayout];
  });

  it.each([
    ["the same mail", "first@bank.test"],
    ["the same bank reference in another mail", "second@bank.test"],
  ])("is a duplicate: %s", async (_name, messageId) => {
    await deliver(await mail());
    const again = await deliver(await mail(messageId), minutes(NOW, 5));
    expect(again.state).toBe("duplicate");
    expect(types()).toEqual(["receipt.test_read"]);
  });

  it.each(["first@bank.test", "second@bank.test"])(
    "is a duplicate when delivered concurrently (%s)",
    async (messageId) => {
      const outs = await Promise.all([deliver(await mail()), deliver(await mail(messageId))]);
      expect(outs.map((o) => o.state).sort()).toEqual(["duplicate", "needs_confirmation"]);
      expect(types()).toEqual(["receipt.test_read"]);
    },
  );

  it("is recognised after the check is started again", async () => {
    await deliver(await mail());
    await startTest(bankMail, "user-1", account, minutes(NOW, 1));
    const again = await deliver(await mail("second@bank.test"), minutes(NOW, 2));
    expect(again.state).toBe("duplicate");
    expect(types()).toEqual(["receipt.test_read"]);
  });

  it("keeps an unpublished announcement owed and still books nothing", async () => {
    const publish = deps.publish;
    let fail = true;
    deps.publish = async (e) => {
      if (fail) throw new Error("nats down");
      return publish(e);
    };
    await expect(deliver(await mail())).rejects.toThrow("nats down");
    fail = false;
    await deliver(await mail());
    await deliver(await mail());
    await republishOwed(deps);
    expect(types()).toEqual(["receipt.test_read"]);
  });
});

describe("a redelivered test transaction mail of an unknown layout", () => {
  it.each([true, false])(
    "asks and books nothing once the first was read (first confirmation %s)",
    async (firstConfirmation) => {
      deps.settings.templateFirstConfirmation = firstConfirmation;
      const first = await deliver(await mail());
      await read(first.receiptId);

      const same = await deliver(await mail(), minutes(NOW, 5));
      expect(same.state).toBe("duplicate");

      const other = await deliver(await mail("second@bank.test"), minutes(NOW, 6));
      await read(other.receiptId);
      expect(await stateOf(other.receiptId)).toBe("duplicate");

      expect(types().filter((t) => t === "receipt.test_read")).toHaveLength(1);
      expect(bookedOrAsked()).toEqual([]);
    },
  );

  it.each([
    ["the same mail, read in order", "first@bank.test", false],
    ["the same mail, read in reverse", "first@bank.test", true],
    ["another mail, read in order", "second@bank.test", false],
    ["another mail, read in reverse", "second@bank.test", true],
  ])("when both are held before any read: %s", async (_name, messageId, reverse) => {
    deps.settings.templateFirstConfirmation = false;
    const a = await deliver(await mail());
    const b = await deliver(await mail(messageId));
    const [x, y] = reverse ? [b, a] : [a, b];
    await read(x.receiptId);
    await read(y.receiptId);
    // The same mail delivered again never makes a second waiting receipt: the redelivery is
    // a duplicate at once and the first receipt is the one read as the test.
    const sameMail = messageId === "first@bank.test";
    expect(await stateOf(sameMail ? b.receiptId : y.receiptId)).toBe("duplicate");
    expect(types().filter((t) => t === "receipt.test_read")).toHaveLength(1);
    expect(bookedOrAsked()).toEqual([]);
  });

  it("when both reads arrive concurrently", async () => {
    deps.settings.templateFirstConfirmation = false;
    const a = await deliver(await mail());
    const b = await deliver(await mail("second@bank.test"));
    await Promise.all([read(a.receiptId), read(b.receiptId)]);
    expect(types().filter((t) => t === "receipt.test_read")).toHaveLength(1);
    expect(bookedOrAsked()).toEqual([]);
  });

  it("asks nothing when the read of the redelivered mail fails verification", async () => {
    const a = await deliver(await mail());
    const b = await deliver(await mail());
    await read(a.receiptId);
    await read(b.receiptId, { ...READ, amountVnd: 999999 });
    expect(await stateOf(b.receiptId)).toBe("duplicate");
    expect(bookedOrAsked()).toEqual([]);
  });

  it("does not let a second receipt with the test reference be confirmed", async () => {
    const a = await deliver(await mail());
    await read(a.receiptId);
    const b = await deliver(await mail("second@bank.test"));
    await read(b.receiptId);
    const result = await confirmTemplateRead(deps, "user-1", b.receiptId, minutes(NOW, 2));
    expect(result.ok).toBe(false);
    expect(bookedOrAsked()).toEqual([]);
  });

  it("still asks about another transaction that only mentions the test reference", async () => {
    const a = await deliver(await mail());
    await read(a.receiptId);
    const body = `${DEBIT_BODY.replace(REF, "FT99999ZZZ999")}\r\nNote: reversal of ${REF}`;
    const b = await deliver(await mail("second@bank.test", body));
    await read(b.receiptId, { ...READ, reference: "FT99999ZZZ999" });
    expect(bookedOrAsked().map((e) => e.type)).toEqual(["receipt.unknown"]);
  });

  it("still books the test receipt when the user confirms it", async () => {
    const a = await deliver(await mail());
    await read(a.receiptId);
    await confirmTemplateRead(deps, "user-1", a.receiptId, minutes(NOW, 2));
    const again = await deliver(await mail(), minutes(NOW, 3));
    expect(again.state).toBe("duplicate");
    expect(types()).toEqual(["template.read_requested", "receipt.test_read", "receipt.parsed"]);
  });
});
