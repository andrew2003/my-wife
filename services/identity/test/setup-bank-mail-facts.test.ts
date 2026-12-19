import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BankAccountListResponseSchema,
  BankMailSettingListResponseSchema,
  SetupProgressResponseSchema,
  type BankMailSetting,
  type PublicBankAccount,
} from "@my-wife/contracts";
import { createApp, createMemoryStore, createSetupChecks } from "../src/index";
import { createSenderMapStore, type SenderMapStore } from "../src/sender-map";

const NOW = new Date("2026-01-01T00:00:00Z");
const SENDER = "alerts@bank.example";
const TASKS = [
  "receipt_email_commitment",
  "bank_accounts",
  "forwarding_confirmation",
  "mail_forwarding",
];

type Kind = PublicBankAccount["kind"];
const account = (
  id: string,
  kind: Kind,
  over: Partial<PublicBankAccount> = {},
): PublicBankAccount => ({
  id,
  name: id,
  code: "AB",
  kind,
  bankBin: "970436",
  accountNumberMasked: "******1234",
  holderName: "NGUYEN VAN A",
  mailSender: SENDER,
  mailSubjectKeyword: "balance",
  emailNotificationsConfirmed: true,
  ...over,
});
const read = (bankAccountId: string, over: Partial<BankMailSetting> = {}): BankMailSetting => ({
  bankAccountId,
  bankBin: "970436",
  senderKey: "bank",
  senderAddress: SENDER,
  bankAccountHint: "1234",
  expectMail: true,
  testState: "read",
  dkimVerified: true,
  testReadAt: NOW.toISOString(),
  ...over,
});

type World = {
  accounts: PublicBankAccount[];
  settings: BankMailSetting[];
  budget?: "down" | "error" | "garbage";
  ingest?: "down" | "error" | "garbage";
  /** Addresses of the admin sender map; the bank of `SENDER` when left out. */
  mapped?: string[];
  senderMap?: "down";
};
const READY: World = {
  accounts: [account("pen", "penalty_savings"), account("spend", "spending")],
  settings: [read("pen"), read("spend")],
};

function setup(world: World) {
  const calls: { url: string; userId: string | undefined }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, userId: (init?.headers as Record<string, string>)["x-user-id"] });
    const isBudget = url === "http://budget/budget/accounts";
    if (!isBudget && url !== "http://ingest/bank-mail-settings") throw new Error("unexpected");
    const mode = isBudget ? world.budget : world.ingest;
    if (mode === "down") throw new Error("connection refused");
    if (mode === "garbage") return new Response(JSON.stringify({ nope: 1 }));
    const body = isBudget
      ? BankAccountListResponseSchema.parse({ ok: true, data: { accounts: world.accounts } })
      : BankMailSettingListResponseSchema.parse({ ok: true, data: { settings: world.settings } });
    return new Response(JSON.stringify(body), { status: mode === "error" ? 503 : 200 });
  }) as typeof fetch;
  const checks = createSetupChecks({
    notifyUrl: () => "http://notify",
    aiUrl: () => "http://ai",
    budgetUrl: () => "http://budget",
    ingestUrl: () => "http://ingest",
    fetch: fetchFn,
  });
  const senderMapStore = createSenderMapStore();
  for (const [i, senderAddress] of (world.mapped ?? [SENDER]).entries())
    void senderMapStore.save({ senderKey: `bank_${i}`, senderAddress, dkimDomain: "bank.example" });
  const downStore: SenderMapStore = {
    ...senderMapStore,
    list: async () => {
      throw new Error("database down");
    },
  };
  const app = createApp(
    loadConfig({
      SESSION_SECRET: "s".repeat(32),
      LOG_LEVEL: "silent",
      SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    }),
    {
      store: createMemoryStore(),
      now: () => NOW,
      publish: () => {},
      senderMapStore: world.senderMap === "down" ? downStore : senderMapStore,
      googleVerifier: async (t) => ({ email: t }),
      checks: { ...checks, channelLinked: async () => true, llmKeyValid: async () => true },
    },
  );
  return { app, calls };
}
type App = ReturnType<typeof setup>["app"];
type Headers = Record<string, string>;

async function user(app: App) {
  await app.inject({
    method: "POST",
    url: "/admin/allowlist",
    headers: { "x-user-role": "admin", "x-user-id": "admin-1" },
    payload: { email: "a@x.com" },
  });
  const res = await app.inject({
    method: "POST",
    url: "/auth/google",
    payload: { idToken: "a@x.com" },
  });
  const id = res.json().data.user.id as string;
  return { id, headers: { "x-user-id": id } };
}
const post = (app: App, headers: Headers, url: string, payload: object) =>
  app.inject({ method: "POST", url, headers, payload });
const record = (app: App, headers: Headers, step: string, skipped = false) =>
  post(app, headers, "/onboarding/steps", { step, skipped });
/** Every required item that does not come from budget or ingest. */
async function completeOthers(app: App, headers: Headers) {
  for (const step of [
    "time_zone",
    "receipt_email_commitment",
    "forwarding_confirmation",
    "sign_contract",
  ])
    await record(app, headers, step);
  await post(app, headers, "/consents", { kind: "camera", textVersion: 1 });
}
async function progress(app: App, headers: Headers) {
  const res = await app.inject({ method: "GET", url: "/onboarding/progress", headers });
  const body = SetupProgressResponseSchema.parse(res.json());
  if (!body.ok) throw new Error("refused");
  return body.data;
}
const finish = (app: App, headers: Headers) =>
  app.inject({ method: "POST", url: "/onboarding/finish", headers });

async function outcome(world: World) {
  const { app } = setup(world);
  const { headers } = await user(app);
  await completeOthers(app, headers);
  // A recorded step never stands in for the facts.
  await record(app, headers, "bank_accounts");
  await record(app, headers, "mail_forwarding");
  const view = await progress(app, headers);
  return { app, headers, view, finished: await finish(app, headers) };
}

describe("bank mail setup facts", () => {
  it("is done and checked with a tested account of each kind", async () => {
    const { app, calls } = setup(READY);
    const { id, headers } = await user(app);
    await completeOthers(app, headers);
    calls.length = 0;
    const view = await progress(app, headers);
    for (const step of ["bank_accounts", "mail_forwarding"])
      expect(view.items.find((i) => i.step === step)).toMatchObject({
        status: "done",
        checked: true,
        required: true,
      });
    expect(view.missing).toEqual([]);
    expect(calls.map((c) => c.url)).toContain("http://ingest/bank-mail-settings");
    expect(calls.every((c) => c.userId === id)).toBe(true);
    expect((await finish(app, headers)).statusCode).toBe(200);
  });

  it("reports the four tasks of step 4 in order, all pending at the start", async () => {
    const { app } = setup({ accounts: [], settings: [] });
    const { headers } = await user(app);
    const view = await progress(app, headers);
    const tasks = view.items.filter((i) => TASKS.includes(i.step));
    expect(tasks.map((i) => i.step)).toEqual(TASKS);
    expect(tasks.every((i) => i.status === "pending" && i.required)).toBe(true);
  });

  it("accepts an untested extra account beside a tested one of each kind", async () => {
    const { finished } = await outcome({
      accounts: [...READY.accounts, account("extra", "spending")],
      settings: READY.settings,
    });
    expect(finished.statusCode).toBe(200);
  });

  const BOTH = ["bank_accounts", "mail_forwarding"];
  const TEST = ["mail_forwarding"];
  const spendWith = (over: Partial<PublicBankAccount>): World => ({
    accounts: [READY.accounts[0]!, account("spend", "spending", over)],
    settings: READY.settings,
  });
  const spendTest = (over: Partial<BankMailSetting>): World => ({
    accounts: READY.accounts,
    settings: [read("pen"), read("spend", over)],
  });

  it.each<[string, World, string[]]>([
    ["no account", { accounts: [], settings: [] }, BOTH],
    ["no penalty_savings", { ...READY, accounts: [READY.accounts[1]!] }, BOTH],
    ["no spending", { ...READY, accounts: [READY.accounts[0]!] }, BOTH],
    [
      "only savings beside spending",
      { ...spendWith({}), accounts: [account("s", "savings"), READY.accounts[1]!] },
      BOTH,
    ],
    ["no mail sender", spendWith({ mailSender: "" }), BOTH],
    ["a sender outside the admin map", spendWith({ mailSender: "me@else.example" }), BOTH],
    ["a sender removed from the admin map", { ...READY, mapped: [] }, BOTH],
    ["a sender map that cannot be read", { ...READY, senderMap: "down" }, BOTH],
    ["a blank subject keyword", spendWith({ mailSubjectKeyword: " " }), BOTH],
    ["no four account digits", spendWith({ accountNumberMasked: "***" }), BOTH],
    ["no test setting", { ...READY, settings: [read("pen")] }, TEST],
    ["a test never started", spendTest({ testState: "never_tested" }), TEST],
    ["a test waiting", spendTest({ testState: "waiting" }), TEST],
    ["a failed test", spendTest({ testState: "failed" }), TEST],
    ["a test of another bank", spendTest({ bankBin: "970418" }), TEST],
    ["a test of other digits", spendTest({ bankAccountHint: "9999" }), TEST],
    ["a test of another sender", spendTest({ senderAddress: "old@bank.example" }), TEST],
  ])("stays pending with %s", async (_, world, expected) => {
    const { view, finished } = await outcome(world);
    expect(view.missing).toEqual(expected);
    for (const step of expected)
      expect(view.items.find((i) => i.step === step)?.status).toBe("pending");
    expect(finished.statusCode).toBe(409);
    expect(finished.json().error).toMatchObject({
      code: "identity.setup_incomplete",
      missing: expected,
    });
  });

  it("matches the sender without regard to case", async () => {
    const { finished } = await outcome(spendTest({ senderAddress: SENDER.toUpperCase() }));
    expect(finished.statusCode).toBe(200);
  });

  it("finds an account sender in the map without regard to case or spaces", async () => {
    const { finished } = await outcome(spendWith({ mailSender: ` ${SENDER.toUpperCase()} ` }));
    expect(finished.statusCode).toBe(200);
  });

  it.each<[string, World, string[]]>(
    (["down", "error", "garbage"] as const).flatMap((mode) => [
      [`budget is ${mode}`, { ...READY, budget: mode }, BOTH] as [string, World, string[]],
      [`ingest is ${mode}`, { ...READY, ingest: mode }, TEST] as [string, World, string[]],
    ]),
  )("stays pending when %s", async (_, world, expected) => {
    const { app, headers, view, finished } = await outcome(world);
    expect(view.missing).toEqual(expected);
    expect(finished.statusCode).toBe(409);
    const res = await app.inject({ method: "GET", url: "/onboarding/checklist", headers });
    expect(res.json().data.items).toContainEqual({
      step: "mail_forwarding",
      status: "pending",
      checked: false,
    });
  });
});
