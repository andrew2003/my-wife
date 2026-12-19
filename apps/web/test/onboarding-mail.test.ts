import type { BankMailSetting, SetupProgressResponseSchema } from "@my-wife/contracts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  accountStatus,
  commitReceiptEmail,
  draftFilled,
  draftProblem,
  dropEmptyTab,
  groupedCode,
  itemsLeft,
  recognisedCode,
  tasksDone,
  initialDrafts,
  loadBankMail,
  mailDone,
  needsSaving,
  newDraft,
  OTHER_BANK,
  saveAccount,
  startAccountTest,
  testRows,
  type AccountDraft,
  type BankAccountView,
} from "../lib/onboarding-mail";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Answer = () => Response;
function gateway(answers: Record<string, Answer> = {}) {
  const calls: { key: string; body?: unknown }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push({ key, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return answers[key]?.() ?? json(500, {});
  };
  return { f, calls };
}
const ok =
  (data: unknown): Answer =>
  () =>
    json(200, { ok: true, data });
const refuse =
  (status: number, code: string, field?: string): Answer =>
  () =>
    json(status, { ok: false, error: { code, ...(field ? { details: { field } } : {}) } });

const account = (over: Partial<BankAccountView> = {}): BankAccountView => ({
  id: "a1",
  name: "Penalty",
  code: "TP",
  kind: "penalty_savings",
  bankBin: "970436",
  holderName: "NGUYEN VAN MAU",
  mailSender: "alerts@bank.example.test",
  mailSubjectKeyword: "Balance change",
  emailNotificationsConfirmed: false,
  accountNumberMasked: "******1111",
  fundingCode: "MW-F-C1-TP",
  ...over,
});
const setting = (over: Partial<BankMailSetting> = {}): BankMailSetting => ({
  bankAccountId: "a1",
  bankBin: "970436",
  senderKey: "bank",
  senderAddress: "alerts@bank.example.test",
  bankAccountHint: "1111",
  expectMail: true,
  testState: "never_tested",
  ...over,
});
const filled = (over: Partial<AccountDraft> = {}): AccountDraft => ({
  ...newDraft("d1", "penalty_savings"),
  name: "Penalty",
  code: "TP",
  number: "9990001111",
  holder: "NGUYEN VAN MAU",
  sender: "alerts@bank.example.test",
  subject: "Balance change",
  ...over,
});

describe("initialDrafts", () => {
  it("starts with two empty tabs: penalty savings, then spending", () => {
    const drafts = initialDrafts([], "");
    expect(drafts.map((d) => [d.kind, d.id, d.name])).toEqual([
      ["penalty_savings", null, ""],
      ["spending", null, ""],
    ]);
    expect(new Set(drafts.map((d) => d.key)).size).toBe(2);
    expect(drafts.map((d) => d.bank)).toEqual(["970436", "970436"]);
  });

  it.each([
    ["ACB", "970416"],
    ["  techcombank ", "970407"],
    ["A bank I made up", "970436"],
  ])("prefills the first account bank from the setup answer %s", (answer, bin) => {
    expect(initialDrafts([], answer).map((d) => d.bank)).toEqual([bin, "970436"]);
  });

  it("shows the saved accounts and adds a tab for a missing kind", () => {
    const drafts = initialDrafts([account({ kind: "spending" })], "ACB");
    expect(drafts.map((d) => [d.id, d.kind, d.bank])).toEqual([
      ["a1", "spending", "970436"],
      [null, "penalty_savings", "970436"],
    ]);
    expect(drafts[0]).toMatchObject({
      number: "",
      maskedNumber: "******1111",
      fundingCode: "MW-F-C1-TP",
      sender: "alerts@bank.example.test",
    });
    expect(draftFilled(drafts[0]!)).toBe(true);
  });
});

describe("tab and status line", () => {
  it("names the first thing missing", () => {
    const penalty = filled();
    const spending = filled({ key: "d2", kind: "spending", code: "CT" });
    expect(accountStatus([filled({ kind: "savings" }), spending])).toBe("penaltyMissing");
    expect(accountStatus([penalty])).toBe("spendingMissing");
    expect(accountStatus([penalty, newDraft("d2", "spending")])).toBe("fieldMissing");
    expect(accountStatus([penalty, spending])).toBe("complete");
  });

  it("needs the bank name for another bank", () => {
    expect(draftFilled(filled({ bank: OTHER_BANK }))).toBe(false);
    expect(draftFilled(filled({ bank: OTHER_BANK, bankName: "Mine" }))).toBe(true);
  });
});

describe("checks before saving", () => {
  it.each<[Partial<AccountDraft>, string, string]>([
    [{ bank: OTHER_BANK, bankName: "Mine" }, "onboarding.mail.alert.otherBank", "bank"],
    [{ code: "T" }, "onboarding.mail.alert.codeInvalid", "code"],
    [{ code: "T1" }, "onboarding.mail.alert.codeInvalid", "code"],
    [{ number: "12345" }, "onboarding.mail.alert.number", "number"],
  ])("refuses %o and sends nothing", async (over, key, field) => {
    const g = gateway();
    expect(draftProblem(filled(over))).toEqual({ key, field });
    expect(await saveAccount(filled(over), g.f)).toMatchObject({ ok: false, alert: { key } });
    expect(g.calls).toEqual([]);
  });
});

const created = ok({ account: account() });

describe("saveAccount", () => {
  it("creates the account, then saves the mail settings with the same sender", async () => {
    const g = gateway({
      "POST /api/budget/accounts": created,
      "PUT /api/ingest/bank-mail-settings/a1": ok(setting()),
    });
    const result = await saveAccount(filled({ code: "tp" }), g.f);
    expect(result).toEqual({ ok: true, account: account(), setting: setting() });
    expect(g.calls).toEqual([
      {
        key: "POST /api/budget/accounts",
        body: {
          kind: "penalty_savings",
          name: "Penalty",
          code: "TP",
          bankBin: "970436",
          accountNumber: "9990001111",
          holderName: "NGUYEN VAN MAU",
          mailSender: "alerts@bank.example.test",
          mailSubjectKeyword: "Balance change",
        },
      },
      {
        key: "PUT /api/ingest/bank-mail-settings/a1",
        body: { senderAddress: "alerts@bank.example.test", expectMail: true },
      },
    ]);
  });

  it("updates a saved account and keeps the stored number when none is typed", async () => {
    const g = gateway({
      "PUT /api/budget/accounts/a1": created,
      "PUT /api/ingest/bank-mail-settings/a1": ok(setting()),
    });
    const [draft] = initialDrafts([account()], "");
    await saveAccount(draft!, g.f);
    expect(g.calls[0]!.key).toBe("PUT /api/budget/accounts/a1");
    expect(g.calls[0]!.body).not.toHaveProperty("accountNumber");
  });

  it("reports an unknown sender on that field, with the account already saved", async () => {
    const g = gateway({
      "POST /api/budget/accounts": created,
      "PUT /api/ingest/bank-mail-settings/a1": refuse(422, "unknown_sender", "senderAddress"),
    });
    expect(await saveAccount(filled(), g.f)).toEqual({
      ok: false,
      account: account(),
      alert: { key: "onboarding.mail.alert.unknownSender", field: "sender" },
    });
  });

  it.each<[number, string, string | undefined, string, string | undefined]>([
    [400, "budget.account_code_invalid", "code", "codeInvalid", "code"],
    [400, "budget.account_code_reserved", "code", "codeReserved", "code"],
    [409, "budget.account_code_taken", "code", "codeTaken", "code"],
    [409, "budget.account_locked", "kind", "locked", "kind"],
    [400, "budget.account_invalid", "accountNumber", "invalid", "number"],
    [404, "budget.cycle_not_found", undefined, "noCycle", undefined],
    [500, "internal_error", undefined, "save", undefined],
  ])("turns %i %s into an alert", async (status, code, field, alert, at) => {
    const g = gateway({ "POST /api/budget/accounts": refuse(status, code, field) });
    expect(await saveAccount(filled(), g.f)).toEqual({
      ok: false,
      alert: { key: `onboarding.mail.alert.${alert}`, ...(at ? { field: at } : {}) },
    });
    expect(g.calls).toHaveLength(1);
  });

  it("refuses an answer that does not match the contract", async () => {
    const g = gateway({ "POST /api/budget/accounts": ok({ account: { id: "a1" } }) });
    expect(await saveAccount(filled(), g.f)).toEqual({
      ok: false,
      alert: { key: "onboarding.mail.alert.save" },
    });
  });
});

describe("needsSaving", () => {
  const [saved] = initialDrafts([account()], "");
  it("saves only a full draft that differs from what is stored", () => {
    expect(needsSaving(newDraft("d1", "spending"), undefined, undefined)).toBe(false);
    expect(needsSaving(filled(), undefined, undefined)).toBe(true);
    expect(needsSaving(saved!, saved!, setting())).toBe(false);
    expect(needsSaving({ ...saved!, holder: "OTHER" }, saved!, setting())).toBe(true);
    // The account is stored but its mail settings were refused or never sent.
    expect(needsSaving(saved!, saved!, undefined)).toBe(true);
  });
});

describe("startAccountTest", () => {
  const [draft] = initialDrafts([account()], "");
  const test = "POST /api/ingest/bank-mail-settings/a1/test";

  it("starts the check of a saved account", async () => {
    const g = gateway({ [test]: ok(setting({ testState: "waiting" })) });
    expect(await startAccountTest(draft!, setting(), g.f)).toEqual({
      ok: true,
      setting: setting({ testState: "waiting" }),
    });
    expect(g.calls).toEqual([{ key: test }]);
  });

  it("saves the mail settings first when there are none", async () => {
    const g = gateway({
      "PUT /api/ingest/bank-mail-settings/a1": ok(setting()),
      [test]: ok(setting({ testState: "waiting" })),
    });
    await startAccountTest(draft!, undefined, g.f);
    expect(g.calls.map((c) => c.key)).toEqual(["PUT /api/ingest/bank-mail-settings/a1", test]);
  });

  it("reports a refusal", async () => {
    const g = gateway({ [test]: refuse(404, "not_found") });
    expect(await startAccountTest(draft!, setting(), g.f)).toEqual({
      ok: false,
      alert: { key: "onboarding.mail.alert.test" },
    });
  });
});

describe("testRows", () => {
  it("lists each saved account with its state, never the full number", () => {
    const drafts = initialDrafts(
      [account(), account({ id: "a2", kind: "spending", accountNumberMasked: "******2222" })],
      "",
    );
    const rows = testRows(drafts, [
      setting({
        testState: "read",
        dkimVerified: true,
        testReadMemo: "MW-F-C1-TP <b>made-up</b> transfer",
      }),
      setting({ bankAccountId: "a2", testState: "failed", testHint: "check_sender" }),
    ]);
    expect(rows).toEqual([
      {
        key: "a1",
        kind: "penalty_savings",
        bank: "Vietcombank",
        last4: "1111",
        state: "read",
        memo: "MW-F-C1-TP <b>made-up</b> transfer",
        dkim: true,
      },
      {
        key: "a2",
        kind: "spending",
        bank: "Vietcombank",
        last4: "2222",
        state: "failed",
        hint: "check_sender",
        dkim: false,
      },
    ]);
  });
});

type Items = Extract<z.infer<typeof SetupProgressResponseSchema>, { ok: true }>["data"]["items"];

describe("mailDone", () => {
  it("turns each ring by its own progress item", () => {
    const items = [
      "receipt_email_commitment",
      "bank_accounts",
      "forwarding_confirmation",
      "mail_forwarding",
    ] as const;
    const at = (done: string): Items =>
      items.map((step) => ({
        step,
        status: step === done ? "done" : "pending",
        checked: false,
        required: true,
      }));
    expect(mailDone(at("bank_accounts"))).toEqual({
      commit: false,
      accounts: true,
      forwarding: false,
      test: false,
    });
  });
});

const reads = {
  "GET /api/budget/accounts": ok({ accounts: [account()] }),
  "GET /api/ingest/bank-mail-settings": ok({ settings: [setting()] }),
  "GET /api/ingest/forwarding/address": ok({
    address: "u-7f3k9@in.mywife.example",
    pendingConfirmationCode: null,
    confirmationExpiresAt: null,
  }),
  "GET /api/ingest/forwarding/pending": ok({
    pendingConfirmationCode: "482 913 771",
    confirmationLink: null,
    confirmationExpiresAt: null,
  }),
};

describe("loadBankMail", () => {
  it("reads accounts, settings, the address and the pending code", async () => {
    expect(await loadBankMail(gateway(reads).f)).toEqual({
      accounts: [account()],
      settings: [setting()],
      address: "u-7f3k9@in.mywife.example",
      code: "482 913 771",
    });
  });

  it.each(Object.keys(reads))("fails when %s cannot be read", async (key) => {
    expect(await loadBankMail(gateway({ ...reads, [key]: refuse(502, "x") }).f)).toBeNull();
  });
});

describe("commitReceiptEmail", () => {
  const consent = ok({
    consent: {
      kind: "email",
      textVersion: 1,
      grantedAt: "2026-01-01T00:00:00.000Z",
      revokedAt: null,
    },
  });
  const step = ok({ step: "receipt_email_commitment", skipped: false });

  it("grants the email and bank consents, then records the commitment", async () => {
    const g = gateway({ "POST /api/consents": consent, "POST /api/onboarding/steps": step });
    expect(await commitReceiptEmail(g.f)).toEqual({ ok: true });
    expect(g.calls.map((c) => c.body)).toEqual([
      { kind: "email", textVersion: 1 },
      { kind: "bank", textVersion: 1 },
      { step: "receipt_email_commitment", skipped: false },
    ]);
  });

  it("names an outdated consent text and records nothing", async () => {
    const g = gateway({
      "POST /api/consents": refuse(409, "identity.consent_text_outdated"),
    });
    expect(await commitReceiptEmail(g.f)).toEqual({
      ok: false,
      errorKey: "onboarding.mail.alert.consentOutdated",
    });
    expect(g.calls).toHaveLength(1);
  });

  it("reports a failed record", async () => {
    const g = gateway({ "POST /api/consents": consent });
    expect(await commitReceiptEmail(g.f)).toEqual({
      ok: false,
      errorKey: "onboarding.error.save",
    });
  });
});

describe("recognisedCode", () => {
  it.each([
    ["MW-F-C01-TP made-up test transfer", "MW-F-C01-TP"],
    ["CK mwfc01tp chuyen tien", "MW-F-C01-TP"],
    ["ref MW F C01 TP.", "MW-F-C01-TP"],
    ["MW-F-C01-TPX other", undefined],
    ["no code here", undefined],
    [undefined, undefined],
  ])("takes only the account code from %s", (memo, code) => {
    expect(recognisedCode(memo, "MW-F-C01-TP")).toBe(code);
  });

  it("finds nothing without an issued code", () => {
    expect(recognisedCode("MW-F-C01-TP", "")).toBeUndefined();
  });
});

describe("groupedCode", () => {
  it.each([
    ["482913771", "482 913 771"],
    ["482 913 771", "482 913 771"],
    ["12345", "12 345"],
  ])("groups %s", (raw, shown) => expect(groupedCode(raw)).toBe(shown));
});

describe("extra tabs", () => {
  const items: Items = [{ step: "bank_accounts", status: "done", checked: true, required: true }];
  const full = [filled(), filled({ key: "d2", kind: "spending", code: "CT" })];
  const extra = newDraft("added-1", "spending");

  it("keeps task 2 open while any listed tab is incomplete", () => {
    expect(tasksDone(items, full).accounts).toBe(true);
    expect(tasksDone(items, [...full, extra]).accounts).toBe(false);
  });

  it("counts that task among the items left, once", () => {
    expect(itemsLeft([], [...full, extra])).toBe(1);
    expect(itemsLeft(["mail_forwarding"], [...full, extra])).toBe(2);
    expect(itemsLeft(["bank_accounts"], [...full, extra])).toBe(1);
    expect(itemsLeft(["sign_contract"], full)).toBe(0);
    expect(itemsLeft(["mail_forwarding"], undefined)).toBe(1);
  });

  it("drops an unsaved all-empty extra tab that is left, and no other", () => {
    const all = [...full, extra];
    expect(dropEmptyTab(all, "added-1")).toEqual(full);
    expect(dropEmptyTab([newDraft("new-spending", "spending")], "new-spending")).toHaveLength(1);
    expect(dropEmptyTab([...full, { ...extra, holder: "A" }], "added-1")).toHaveLength(3);
    expect(dropEmptyTab([...full, { ...extra, id: "a9" }], "added-1")).toHaveLength(3);
    expect(dropEmptyTab(all, "d1")).toHaveLength(3);
  });
});
