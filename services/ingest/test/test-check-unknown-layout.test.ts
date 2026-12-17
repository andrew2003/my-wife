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
import { fingerprintOfMail, processInbound, type PipelineDeps } from "../src/pipeline";
import { MemoryIngestStore } from "../src/store";
import { BANK_ADDRESS, BANK_DOMAIN, buildMail, DEBIT_BODY, testResolver } from "./fixtures";

const START = new Date("2026-11-26T03:50:00.000Z");
const NOW = new Date("2026-11-26T04:00:00.000Z");
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

const READ = {
  amountVnd: 150000,
  reference: "FT26330ABC123",
  occurredAt: "2026-11-26T10:15:30+07:00",
  accountTail: "1234",
  direction: "out",
};

const senderMap = [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }];
const account = { id: "acc-1", bankBin: "970400", accountNumberMasked: "******1234" };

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
});

const types = () => events.map((e) => e.type);
const start = (at = START) => startTest(bankMail, "user-1", account, at);
const state = async () => (await bankMail.find("user-1", "acc-1"))?.testState;

const send = async (body = DEBIT_BODY) => {
  const out = await processInbound(
    { toAddress: "u-tok123@in.example.test", raw: await buildMail({ body }) },
    deps,
    NOW,
  );
  if (out.state === "unknown_address") throw new Error("unknown address");
  return out.receiptId;
};

const read = (receiptId: string, fields: Record<string, unknown> = READ) =>
  handleTemplateReadMessage(
    deps,
    { name: "ai.template_read_result", payload: { receiptId, fields, confidence: 0.99 } },
    minutes(NOW, 1),
  );

describe("a waiting test check and a transaction with an unknown layout", () => {
  beforeEach(async () => {
    await start();
  });

  it("asks for a read but does not announce unknown spend on arrival", async () => {
    await send();
    expect(types()).toEqual(["template.read_requested"]);
  });

  it.each([true, false])(
    "announces only the test read and books nothing (first confirmation %s)",
    async (firstConfirmation) => {
      deps.settings.templateFirstConfirmation = firstConfirmation;
      const id = await send();
      await read(id);
      expect(types()).toEqual(["template.read_requested", "receipt.test_read"]);
      expect((await deps.store.findById(id))?.state).toBe("needs_confirmation");
    },
  );

  it("books when the user confirms, still without an unknown-spend announcement", async () => {
    const id = await send();
    await read(id);
    await confirmTemplateRead(deps, "user-1", id, minutes(NOW, 2));
    expect(types()).toEqual(["template.read_requested", "receipt.test_read", "receipt.parsed"]);
  });

  it("announces unknown spend once the read shows another account", async () => {
    const id = await send(DEBIT_BODY.replace("****1234", "****9999"));
    await read(id, { ...READ, accountTail: "9999" });
    expect(types()).toEqual(["template.read_requested", "receipt.unknown"]);
    expect(events[1]?.payload).toMatchObject({ receiptId: id, sender: "bank" });
    expect(await state()).toBe("waiting");
  });

  it("books another account's spend at once when no confirmation is asked", async () => {
    deps.settings.templateFirstConfirmation = false;
    const id = await send(DEBIT_BODY.replace("****1234", "****9999"));
    await read(id, { ...READ, accountTail: "9999" });
    expect(types()).toEqual(["template.read_requested", "receipt.parsed"]);
  });

  it("announces a failed read once the check can no longer be answered by it", async () => {
    const id = await send();
    await start(minutes(NOW, 1));
    await read(id, { ...READ, amountVnd: 999999 });
    expect(types()).toEqual(["template.read_requested", "receipt.unknown"]);
  });

  it.each([
    ["the model proposed no fields", null],
    ["a proposed value is not in the mail", { ...READ, amountVnd: 999999 }],
  ])("announces unknown spend and books nothing when %s", async (_name, fields) => {
    const id = await send();
    await handleTemplateReadMessage(
      deps,
      { name: "ai.template_read_result", payload: { receiptId: id, fields, confidence: 0.99 } },
      minutes(NOW, 1),
    );
    expect(types()).toEqual(["template.read_requested", "receipt.unknown"]);
    expect(events[1]?.payload).toMatchObject({ receiptId: id, sender: "bank" });
    const record = await deps.store.findById(id);
    expect(record?.state).toBe("needs_confirmation");
    expect(record?.pendingEvent).toBeUndefined();
    expect(await state()).toBe("waiting");
  });

  it("keeps the announcement of a failed read owed until it can be published", async () => {
    const id = await send();
    const publish = deps.publish;
    deps.publish = async () => {
      throw new Error("bus down");
    };
    await expect(read(id, { ...READ, amountVnd: 999999 })).rejects.toThrow("bus down");
    deps.publish = publish;
    await republishOwed(deps);
    expect(types()).toEqual(["template.read_requested", "receipt.unknown"]);
  });

  it("can still answer the check after a failed read", async () => {
    const id = await send();
    await read(id, { ...READ, amountVnd: 999999 });
    await read(id);
    expect(types()).toEqual(["template.read_requested", "receipt.unknown", "receipt.test_read"]);
  });

  it("still reports a read that failed for good", async () => {
    const id = await send();
    await read(id, { ...READ, amountVnd: 999999 });
    await read(id, { ...READ, amountVnd: 999999 });
    expect(types()).toEqual(["template.read_requested", "receipt.unknown", "receipt.failed"]);
  });

  it("holds a mail whose learned parser failed", async () => {
    const body = DEBIT_BODY.replace("FT26330ABC123", "?");
    await deps.learning!.templates.save({
      id: "tpl-1",
      userId: "user-1",
      senderKey: "bank",
      fingerprint: await fingerprintOfMail(await buildMail({ body })),
      state: "learning",
      version: 1,
      parserData: {
        amountLabel: "Debit",
        direction: "out",
        refLabel: "Ref",
        timeLabel: "Time",
        accountLabel: "Account",
        utcOffsetMinutes: 420,
      },
      matchCount: 0,
      failureCount: 0,
      history: [],
    });
    await send(body);
    expect(types()).toEqual(["template.read_requested"]);
  });
});

describe("unknown spend that no test check can claim", () => {
  const onArrival = ["receipt.unknown", "template.read_requested"];

  it.each([
    ["no check was started", async () => undefined],
    ["the check had timed out", async () => void (await start(minutes(NOW, -31)))],
    ["the check started after the mail", async () => void (await start(minutes(NOW, 1)))],
  ])("is announced on arrival when %s", async (_name, arrange) => {
    await arrange();
    await send();
    expect(types()).toEqual(onArrival);
  });

  it("uses the user's own timeout", async () => {
    deps.testReadTimeout = async () => 5;
    await start();
    await send();
    expect(types()).toEqual(onArrival);
  });

  it("is announced on arrival when no model read can follow", async () => {
    delete deps.learning;
    await start();
    await send();
    expect(types()).toEqual(["receipt.unknown"]);
  });

  it("is not announced a second time once verified", async () => {
    const id = await send();
    await read(id);
    expect(types()).toEqual(onArrival);
  });
});
