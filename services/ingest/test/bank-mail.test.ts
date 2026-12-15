import { beforeEach, describe, expect, it } from "vitest";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { MemoryIngestStore } from "../src/store";
import { createMailauthVerifier } from "../src/dkim";
import { BASIC_BANK_TEMPLATE, fingerprintTemplate } from "../src/templates";
import { expireTests, MemoryBankMailStore, saveBankMailSetting, startTest } from "../src/bank-mail";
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
const TO = "u-tok123@in.example.test";
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

let events: EventEnvelope[];
let bankMail: MemoryBankMailStore;
let deps: PipelineDeps;
let seq = 0;

const senderMap = [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }];

beforeEach(async () => {
  events = [];
  seq = 0;
  bankMail = new MemoryBankMailStore();
  deps = {
    store: new MemoryIngestStore(),
    verifyDkim: createMailauthVerifier(testResolver),
    users: {
      resolve: async (t) => (t === "tok123" ? { userId: "user-1", emailConsent: true } : null),
    },
    senderMap,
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
    publish: async (e) => {
      const parsed = parseEvent(e);
      if (!parsed.success) throw new Error(parsed.error);
      events.push(parsed.data);
    },
    newId: () => `id-${++seq}`,
    settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
    bankMail,
  };
  await saveBankMailSetting(
    bankMail,
    senderMap,
    {
      userId: "user-1",
      bankAccountId: "acc-1",
      bank: "Bank",
      senderKey: "bank",
      bankAccountHint: "1234",
      expectMail: true,
    },
    START,
  );
});

const run = async (now = NOW, body = DEBIT_BODY) =>
  processInbound({ toAddress: TO, raw: await buildMail({ body }) }, deps, now);
const types = () => events.map((e) => e.type);
const state = async () => (await bankMail.find("user-1", "acc-1"))?.testState;

describe("bank-mail settings", () => {
  it("starts as never_tested and rejects a sender outside the admin map", async () => {
    expect(await state()).toBe("never_tested");
    await expect(
      saveBankMailSetting(
        bankMail,
        senderMap,
        {
          userId: "user-1",
          bankAccountId: "acc-2",
          bank: "X",
          senderKey: "nope",
          bankAccountHint: "9",
          expectMail: true,
        },
        START,
      ),
    ).rejects.toThrow(/sender/);
  });

  it("keeps the test state when the settings are edited again", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await saveBankMailSetting(
      bankMail,
      senderMap,
      {
        userId: "user-1",
        bankAccountId: "acc-1",
        bank: "Bank 2",
        senderKey: "bank",
        bankAccountHint: "1234",
        expectMail: true,
      },
      NOW,
    );
    expect(await state()).toBe("waiting");
  });
});

describe("test-transaction check", () => {
  it("becomes read and emits receipt.test_read once for a matching receipt", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    expect(await state()).toBe("waiting");
    const out = await run();
    expect(out.state).toBe("needs_confirmation");
    expect(await state()).toBe("read");
    expect(types()).toEqual(["receipt.test_read"]);
    expect(events[0]?.payload).toMatchObject({ bankAccountId: "acc-1", bankAccountHint: "1234" });
    // A second receipt for the same account does not emit it again.
    await processInbound(
      {
        toAddress: TO,
        raw: await buildMail({
          body: DEBIT_BODY.replace("FT26330ABC123", "FT26330ZZZ999"),
          messageId: "m2@bank.test",
        }),
      },
      deps,
      minutes(NOW, 1),
    );
    expect(types().filter((t) => t === "receipt.test_read")).toHaveLength(1);
  });

  it("does not book the test receipt as a normal transaction", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await run();
    expect(types()).not.toContain("receipt.parsed");
  });

  it("ignores a receipt of another account", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await run(NOW, DEBIT_BODY.replace("****1234", "****9999"));
    expect(await state()).toBe("waiting");
    expect(types()).toEqual(["receipt.parsed"]);
  });

  it("does nothing when no check was started", async () => {
    await run();
    expect(await state()).toBe("never_tested");
    expect(types()).toEqual(["receipt.parsed"]);
  });

  it("fails with a hint when no receipt arrives before the timeout", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await expireTests(bankMail, "user-1", minutes(START, 29));
    expect(await state()).toBe("waiting");
    await expireTests(bankMail, "user-1", minutes(START, 30));
    const s = await bankMail.find("user-1", "acc-1");
    expect(s?.testState).toBe("failed");
    expect(s?.testHint).toBe("check_forwarding_filter");
  });

  it("uses the configured timeout", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await expireTests(bankMail, "user-1", minutes(START, 6), 5);
    expect(await state()).toBe("failed");
  });

  it("does not read a receipt that arrives after the timeout", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await run(minutes(START, 31));
    expect(await state()).toBe("failed");
    expect(types()).not.toContain("receipt.test_read");
  });

  it("can be started again after a failure", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    await expireTests(bankMail, "user-1", minutes(START, 31));
    await startTest(bankMail, "user-1", "acc-1", minutes(START, 40));
    expect(await state()).toBe("waiting");
  });
});

describe("bank-mail routes", () => {
  it("starts the check and lists the state, failing it after the timeout", async () => {
    const { loadConfig } = await import("@my-wife/config");
    const { createApp } = await import("../src/index");
    let at = START;
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        ingest: { ...deps, secret: "s", now: () => at },
      },
    );
    const h = { "x-user-id": "user-1" };
    const started = await app.inject({
      method: "POST",
      url: "/bank-mail-settings/acc-1/test",
      headers: h,
    });
    expect(started.json().data.testState).toBe("waiting");
    at = minutes(START, 30);
    const list = await app.inject({ method: "GET", url: "/bank-mail-settings", headers: h });
    expect(list.json().data.settings[0]).toMatchObject({
      testState: "failed",
      testHint: "check_forwarding_filter",
    });
    expect((await app.inject({ method: "GET", url: "/bank-mail-settings" })).statusCode).toBe(401);
    const bad = await app.inject({
      method: "PUT",
      url: "/bank-mail-settings/acc-9",
      headers: h,
      payload: { bank: "B", senderKey: "nope", bankAccountHint: "1", expectMail: true },
    });
    expect(bad.statusCode).toBe(422);
  });
});

describe("failure handling", () => {
  it("stays waiting when publishing receipt.test_read fails, so a retry can succeed", async () => {
    await startTest(bankMail, "user-1", "acc-1", START);
    const publish = deps.publish;
    let fail = true;
    deps.publish = async (e) => {
      if (fail && e.type === "receipt.test_read") throw new Error("nats down");
      return publish(e);
    };
    await expect(run()).rejects.toThrow(/nats down/);
    expect(await state()).toBe("waiting");
    fail = false;
    await run();
    expect(await state()).toBe("read");
    expect(types()).toContain("receipt.test_read");
  });

  const setup = async (find?: () => Promise<never>) => {
    const { loadConfig } = await import("@my-wife/config");
    const { createApp } = await import("../src/index");
    if (find) bankMail.find = find;
    return createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      ingest: { ...deps, secret: "s", now: () => START },
    });
  };
  const h = { "x-user-id": "user-1" };

  it.each([
    ["bank", { bank: " ", senderKey: "bank", bankAccountHint: "1" }],
    ["senderKey", { bank: "B", senderKey: "", bankAccountHint: "1" }],
    ["hint", { bank: "B", senderKey: "bank", bankAccountHint: "" }],
    ["whitespace hint", { bank: "B", senderKey: "bank", bankAccountHint: "  " }],
  ])("rejects an empty %s with 400", async (_n, payload) => {
    const app = await setup();
    const res = await app.inject({
      method: "PUT",
      url: "/bank-mail-settings/acc-1",
      headers: h,
      payload: { ...payload, expectMail: true },
    });
    expect(res.statusCode).toBe(400);
  });

  it("does not turn a store failure into unknown_sender", async () => {
    const app = await setup(async () => {
      throw new Error("db down");
    });
    const res = await app.inject({
      method: "PUT",
      url: "/bank-mail-settings/acc-1",
      headers: h,
      payload: { bank: "B", senderKey: "bank", bankAccountHint: "1", expectMail: true },
    });
    expect(res.statusCode).toBe(500);
  });
});
