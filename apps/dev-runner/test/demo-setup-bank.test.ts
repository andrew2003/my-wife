import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BankAccountListResponseSchema,
  BankMailSettingListResponseSchema,
  SetupProgressResponseSchema,
} from "@my-wife/contracts";
import { createMemoryStore } from "@my-wife/identity";
import { aiDemoOptions } from "../src/ai-options";
import {
  createDemoBankMail,
  DEMO_BANK_SENDER,
  DEMO_FORWARDING_ADDRESS,
  type DemoBankMail,
} from "../src/demo-bank-mail";
import { demoConfigEnv, startDemoFakes, type DemoFakes } from "../src/demo-fakes";
import { prepareDemoLogin, type DemoLogin } from "../src/demo-login";
import {
  DEMO_BANK_MAIL_EMAIL,
  DEMO_BANK_MAIL_USER_ID,
  DEMO_COMMITMENT_EMAIL,
  DEMO_COMMITMENT_USER_ID,
} from "../src/demo-onboarding";
import { runDemoReset } from "../src/demo-reset";
import { seedDemoSetupServices } from "../src/demo-setup";
import { startAll, type Runner } from "../src/runner";

const env = {
  DEMO_LOGIN: "1",
  WEB_URL: "http://localhost:3000",
  DEMO_STATE_FILE: join(mkdtempSync(join(tmpdir(), "demo-bank-")), "state.json"),
};
const SECRET = "s".repeat(40);
const now = new Date();
const config = loadConfig({ SESSION_SECRET: SECRET, LOG_LEVEL: "silent", ...demoConfigEnv(env) });
const store = createMemoryStore();
let login: DemoLogin;
let fakes: DemoFakes;
let bank: DemoBankMail;
let runner: Runner;

beforeAll(async () => {
  login = (await prepareDemoLogin({ env, store, secret: SECRET, now, port: 0 }))!;
  bank = (await createDemoBankMail({
    env,
    ingestUrl: () => runner.urls.ingest,
    budgetUrl: () => runner.urls.budget,
  }))!;
  fakes = (await startDemoFakes({
    env,
    port: 0,
    now: () => new Date(),
    notifyUrl: () => runner.urls.notify,
    deliverTestReceipt: () => bank.deliverTestReceipts(DEMO_BANK_MAIL_USER_ID),
  }))!;
  runner = await startAll(config, {
    ephemeralPorts: true,
    env,
    identity: { store },
    ai: aiDemoOptions(env),
    notify: fakes.notify,
    ingest: bank.ingest,
  });
  await seedDemoSetupServices({ runner, fakesUrl: fakes.url, bank, now });
});
afterAll(async () => {
  await login?.stop();
  await runner?.stop();
  await fakes?.stop();
});

async function call(url: string, userId: string, body?: unknown, method?: string) {
  const res = await fetch(url, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      "x-user-id": userId,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
async function progress(userId: string) {
  const res = await call(`${runner.urls.identity}/onboarding/progress`, userId);
  const body = SetupProgressResponseSchema.parse(res.json);
  if (!body.ok) throw new Error("no progress");
  return body.data;
}
const doneSteps = async (userId: string) =>
  (await progress(userId)).items.filter((i) => i.status === "done").map((i) => i.step);
async function accountsOf(userId: string) {
  const res = await call(`${runner.urls.budget}/budget/accounts`, userId);
  const body = BankAccountListResponseSchema.parse(res.json);
  if (!body.ok) throw new Error("no accounts");
  return body.data.accounts;
}
async function settingsOf(userId: string) {
  const res = await call(`${runner.urls.ingest}/bank-mail-settings`, userId);
  const body = BankMailSettingListResponseSchema.parse(res.json);
  if (!body.ok) throw new Error("no settings");
  return body.data.settings;
}
const STEPS_ONE_TO_THREE = [
  "tour",
  "qa_templates",
  "connect_channel",
  "llm_key",
  "time_zone",
  "notifications_camera_install",
  "do_not_disturb",
];

async function consentKinds(userId: string): Promise<string[]> {
  const res = await call(`${runner.urls.identity}/consents`, userId);
  const body = res.json as { data: { consents: { kind: string }[] } };
  return body.data.consents.map((c) => c.kind).sort();
}

describe("demo account at setup step 4", () => {
  it("starts without the email and bank consents", async () => {
    expect(await consentKinds(DEMO_BANK_MAIL_USER_ID)).toEqual(["camera"]);
  });

  it("is listed by demo:reset together with the step 5 account", async () => {
    const out = await runDemoReset({ DEMO_STATE_FILE: env.DEMO_STATE_FILE });
    expect(out).toContain(DEMO_BANK_MAIL_EMAIL);
    expect(out).toContain(DEMO_COMMITMENT_EMAIL);
  });

  it("signs in at /demo-login/bank-mail with steps 1 to 3 done", async () => {
    const res = await fetch(`${login.url}/demo-login/bank-mail`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://localhost:3000/onboarding");
    const found = await progress(DEMO_BANK_MAIL_USER_ID);
    expect(found.state).toBe("onboarding");
    expect(found.resumeStep).toBe("receipt_email_commitment");
    expect(await doneSteps(DEMO_BANK_MAIL_USER_ID)).toEqual(STEPS_ONE_TO_THREE);
  });

  it("has a draft cycle and no bank account", async () => {
    const res = await call(`${runner.urls.budget}/budget/sample-cycle`, DEMO_BANK_MAIL_USER_ID);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.json)).toContain('"state":"draft"');
    expect(await accountsOf(DEMO_BANK_MAIL_USER_ID)).toEqual([]);
  });

  it("has the forwarding address and confirmation code of the artboard", async () => {
    expect(DEMO_FORWARDING_ADDRESS).toBe("u-7f3k9@in.mywife.example");
    const res = await call(`${runner.urls.ingest}/forwarding/address`, DEMO_BANK_MAIL_USER_ID);
    expect(res.json).toMatchObject({
      data: { address: DEMO_FORWARDING_ADDRESS, pendingConfirmationCode: "482913771" },
    });
  });
});

describe("made-up test receipt", () => {
  const deliver = async () => {
    const res = await fetch(`${fakes.url}/bank/test-receipt`);
    return { status: res.status, json: (await res.json()) as { delivered?: number } };
  };

  it("has nothing to answer before a check is started", async () => {
    expect((await deliver()).status).toBe(409);
  });

  it("passes DKIM and turns the started checks into read", async () => {
    for (const [kind, code, accountNumber] of [
      ["penalty_savings", "PS", "9990001111"],
      ["spending", "SP", "9990002222"],
    ]) {
      const created = await call(`${runner.urls.budget}/budget/accounts`, DEMO_BANK_MAIL_USER_ID, {
        kind,
        name: `Demo ${code}`,
        code,
        bankBin: "970436",
        accountNumber,
        holderName: "NGUYEN VAN MAU",
        mailSender: DEMO_BANK_SENDER,
        mailSubjectKeyword: "Balance change",
      });
      expect(created.status).toBe(201);
      const { id } = (created.json as { data: { account: { id: string } } }).data.account;
      const saved = await call(
        `${runner.urls.ingest}/bank-mail-settings/${id}`,
        DEMO_BANK_MAIL_USER_ID,
        { senderAddress: DEMO_BANK_SENDER, expectMail: true },
        "PUT",
      );
      expect(saved.status).toBe(200);
      const started = await fetch(`${runner.urls.ingest}/bank-mail-settings/${id}/test`, {
        method: "POST",
        headers: { "x-user-id": DEMO_BANK_MAIL_USER_ID },
      });
      expect(started.status).toBe(200);
    }

    // Step 4 starts without the consents; the user signs them there.
    for (const kind of ["email", "bank"]) {
      const signed = await call(`${runner.urls.identity}/consents`, DEMO_BANK_MAIL_USER_ID, {
        kind,
        textVersion: 1,
      });
      expect(signed.status).toBeLessThan(300);
    }
    const res = await deliver();
    expect(res).toEqual({ status: 200, json: { delivered: 2 } });

    const settings = await settingsOf(DEMO_BANK_MAIL_USER_ID);
    expect(settings.map((s) => [s.testState, s.dkimVerified])).toEqual([
      ["read", true],
      ["read", true],
    ]);
    // The memo of each receipt carries the code issued for its account.
    const accounts = await accountsOf(DEMO_BANK_MAIL_USER_ID);
    for (const setting of settings) {
      const code = accounts.find((a) => a.id === setting.bankAccountId)?.fundingCode;
      expect(code).toMatch(/^MW-F-C\d+-/);
      expect(setting.testReadMemo).toContain(code);
    }
    const done = await doneSteps(DEMO_BANK_MAIL_USER_ID);
    expect(done).toContain("bank_accounts");
    expect(done).toContain("mail_forwarding");
  });
});

describe("demo account at setup step 5", () => {
  it("signs in at /demo-login/commitment with only the commitment left", async () => {
    const res = await fetch(`${login.url}/demo-login/commitment`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const found = await progress(DEMO_COMMITMENT_USER_ID);
    expect(found.resumeStep).toBe("sign_contract");
    expect(found.missing).toEqual(["sign_contract"]);
  });

  it("keeps the camera, email and bank consents", async () => {
    expect(await consentKinds(DEMO_COMMITMENT_USER_ID)).toEqual(["bank", "camera", "email"]);
  });

  it("has two made-up accounts with read tests", async () => {
    const accounts = await accountsOf(DEMO_COMMITMENT_USER_ID);
    expect(accounts.map((a) => a.kind).sort()).toEqual(["penalty_savings", "spending"]);
    expect(accounts.every((a) => a.mailSender === DEMO_BANK_SENDER)).toBe(true);
    const settings = await settingsOf(DEMO_COMMITMENT_USER_ID);
    expect(settings.map((s) => s.testState)).toEqual(["read", "read"]);
  });
});

describe("outside the demo", () => {
  it("creates neither the key nor the delivery, and refuses production", async () => {
    const ingestUrl = () => "http://127.0.0.1:1";
    for (const off of [{}, { DEMO_LOGIN: "0" }]) {
      expect(await createDemoBankMail({ env: off, ingestUrl })).toBeUndefined();
    }
    await expect(
      createDemoBankMail({ env: { DEMO_LOGIN: "1", NODE_ENV: "production" }, ingestUrl }),
    ).rejects.toThrow();
  });

  it("serves neither the accounts nor the delivery without DEMO_LOGIN", async () => {
    const empty = createMemoryStore();
    const off = await prepareDemoLogin({ env: {}, store: empty, secret: SECRET, now, port: 0 });
    expect(off).toBeUndefined();
    expect(await empty.findUserById(DEMO_BANK_MAIL_USER_ID)).toBeUndefined();
    expect(await empty.findUserById(DEMO_COMMITMENT_USER_ID)).toBeUndefined();
  });

  it("does not trust the demo key in a runner started without the demo", async () => {
    // The same signed mail the demo delivers, sent to a runner wired like production.
    const mail = await bank.testReceipt("1111", new Date());
    const plain = await startAll(config, {
      ephemeralPorts: true,
      env: {},
      ingest: {
        secret: "other-webhook-secret",
        addresses: bank.ingest.addresses,
      },
    });
    try {
      const admin = { "x-user-id": "admin", "x-user-role": "admin" };
      await fetch(`${plain.urls.identity}/admin/sender-map`, {
        method: "PUT",
        headers: { ...admin, "content-type": "application/json" },
        body: JSON.stringify({
          senderKey: "demo_bank",
          senderAddress: DEMO_BANK_SENDER,
          dkimDomain: "bank.example.test",
        }),
      });
      await fetch(`${plain.urls.identity}/consents`, {
        method: "POST",
        headers: { "x-user-id": DEMO_BANK_MAIL_USER_ID, "content-type": "application/json" },
        body: JSON.stringify({ kind: "email", textVersion: 1 }),
      });
      const res = await fetch(`${plain.urls.ingest}/webhook/inbound-email`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": "other-webhook-secret" },
        body: JSON.stringify({
          toAddress: DEMO_FORWARDING_ADDRESS,
          rawBase64: mail.toString("base64"),
          sizeBytes: mail.length,
        }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "dkim_invalid" } });
    } finally {
      await plain.stop();
    }
  });
});
