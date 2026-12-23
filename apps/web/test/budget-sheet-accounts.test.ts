import {
  BankAccountResponseSchema,
  BankMailSettingListResponseSchema,
  BudgetFundingResponseSchema,
  type BankAccountView,
  type BankMailSetting,
  type FundingAccount,
} from "@my-wife/contracts";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import {
  AccountsPanel,
  TransfersPanel,
  type AccountsPanelProps,
  type TransfersPanelProps,
} from "../components/budget-sheet-accounts-view";
import {
  accountProblem,
  awaitsFunding,
  awaitsMail,
  createLatestReader,
  deleteAccount,
  editAccount,
  nextLoaded,
  unsaved,
  fieldsOf,
  loadAccountData,
  mailState,
  NEW_FIELDS,
  saveAccount,
  testAccount,
  rereadsSheet,
} from "../lib/budget-sheet-accounts";
import { keepsSheet, messagesAfter, type SheetData } from "../lib/budget-sheet";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const account = (over: Partial<BankAccountView> = {}): BankAccountView => ({
  id: id(1),
  name: "Spending account",
  code: "CT",
  kind: "spending",
  bankBin: "970436",
  accountNumberMasked: "******0101",
  holderName: "NGUYEN VAN MAU",
  mailSender: "alerts@bank.example",
  mailSubjectKeyword: "Transfer receipt",
  emailNotificationsConfirmed: true,
  ...over,
});
const penalty = account({
  id: id(2),
  name: "Penalty savings",
  code: "TP",
  kind: "penalty_savings",
  bankBin: "970400",
  accountNumberMasked: "******0103",
  mailSender: "",
  mailSubjectKeyword: "",
  emailNotificationsConfirmed: false,
});
const setting = (over: Partial<BankMailSetting> = {}): BankMailSetting => ({
  bankAccountId: id(1),
  bankBin: "970436",
  senderKey: "bank",
  senderAddress: "alerts@bank.example",
  bankAccountHint: "0101",
  expectMail: true,
  testState: "read",
  dkimVerified: true,
  ...over,
});

const funding = (over: Partial<FundingAccount> = {}): FundingAccount => ({
  bankAccountId: id(1),
  name: "Spending account",
  code: "CT",
  requiredVnd: 7_600_000,
  memo: "MW-F-C04-CT",
  funded: true,
  qrPayload: "000201010212",
  ...over,
});
const cycle = (state: "draft" | "running" = "running") => ({
  id: id(9),
  sequence: 4,
  weeks: 4,
  firstDay: "2026-11-16",
  state,
  openedAt: null,
  closedAt: null,
  commitmentId: null,
});

const sheet: SheetData = {
  cycle: {
    id: id(9),
    state: "running",
    firstDay: "2026-11-16",
    lastDay: "2026-12-13",
    weeks: 4,
    weekIndex: 2,
    totalVnd: 7_600_000,
    weekSplit: "even",
    weekLimitsVnd: [1_900_000, 1_900_000, 1_900_000, 1_900_000],
  },
  readOnly: false,
  fixedCostsNote: null,
  categories: [],
  accounts: [
    {
      entityId: id(1),
      cells: [],
      categories: [
        { id: id(11), name: "Food" },
        { id: id(12), name: "Transport" },
      ],
      cycleAmountVnd: 7_600_000,
    },
    { entityId: id(2), cells: [], categories: [], cycleAmountVnd: 0 },
  ],
};

describe("loadAccountData", () => {
  const gateway = (cycleState: "draft" | "running", fundingStatus = 200) =>
    vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("/api/budget/accounts"))
        return json(200, { ok: true, data: { accounts: [account()] } });
      if (url.startsWith("/api/ingest/bank-mail-settings"))
        return json(200, { ok: true, data: { settings: [setting()] } });
      if (url.startsWith("/api/ingest/forwarding"))
        return json(200, {
          ok: true,
          data: {
            address: "u-1@in.example.test",
            pendingConfirmationCode: null,
            confirmationExpiresAt: null,
          },
        });
      if (fundingStatus !== 200)
        return json(fundingStatus, {
          ok: false,
          error: { code: "budget.cycle_not_awaiting_funds" },
        });
      return json(200, {
        ok: true,
        data: { cycle: cycle(cycleState), accounts: [funding()] },
      });
    });

  it("reads accounts, mail settings, address and the funding list of the viewed cycle", async () => {
    const f = gateway("draft");
    const res = await loadAccountData("next", f);
    expect(f.mock.calls.map(([url]) => url).sort()).toEqual([
      "/api/budget/accounts",
      "/api/budget/funding?cycle=next",
      "/api/ingest/bank-mail-settings",
      "/api/ingest/forwarding/address",
    ]);
    expect(res?.address).toBe("u-1@in.example.test");
    expect(res?.funding).toHaveLength(1);
  });

  it("has no transfer rows for an unsigned current cycle, and fails on other errors", async () => {
    expect((await loadAccountData("current", gateway("draft", 409)))?.funding).toEqual([]);
    expect(await loadAccountData("current", gateway("running", 500))).toBeNull();
    expect(BudgetFundingResponseSchema).toBeDefined();
    expect(BankMailSettingListResponseSchema).toBeDefined();
  });
});

describe("mail state", () => {
  const state = (a: BankAccountView, s: BankMailSetting | undefined) => mailState(fieldsOf(a), s);
  it("reads the chip from the account fields and the ingest setting", () => {
    expect(state(account(), setting())).toEqual({ kind: "read", ok: true });
    expect(state(penalty, undefined)).toEqual({ kind: "incomplete", ok: false });
    expect(state(account(), undefined)).toEqual({ kind: "not_sent", ok: false });
    expect(state(account({ mailSender: "new@bank.example" }), setting()).kind).toBe("not_sent");
    expect(state(account(), setting({ testState: "waiting" })).kind).toBe("waiting");
    expect(state(account(), setting({ testState: "failed", testHint: "check_sender" }))).toEqual({
      kind: "failed",
      ok: false,
      hint: "check_sender",
    });
  });
});

describe("writes", () => {
  const stored = (a: BankAccountView) =>
    BankAccountResponseSchema.parse({ ok: true, data: { account: a } });
  const gateway = (a: BankAccountView, ingest: Response | null = null) =>
    vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("/api/budget")) return json(200, stored(a));
      return ingest?.clone() ?? json(200, { ok: true, data: setting() });
    });
  const sent = (f: ReturnType<typeof gateway>) =>
    f.mock.calls.map(([url, init]) => [
      init?.method,
      url,
      init?.body ? JSON.parse(String(init.body)) : undefined,
    ]);

  it("sends the whole body without a number unless a new one was typed", async () => {
    const f = gateway(account({ name: "Daily" }));
    const fields = { ...fieldsOf(account()), name: "Daily" };
    expect(await saveAccount(account(), fields, f)).toMatchObject({ stored: true, errorKey: null });
    expect(sent(f)).toEqual([
      [
        "PUT",
        `/api/budget/accounts/${id(1)}`,
        {
          kind: "spending",
          name: "Daily",
          code: "CT",
          bankBin: "970436",
          holderName: "NGUYEN VAN MAU",
          mailSender: "alerts@bank.example",
          mailSubjectKeyword: "Transfer receipt",
        },
      ],
    ]);
  });

  it("saves a changed sender in budget and then in ingest", async () => {
    const changed = account({ mailSender: "new@bank.example" });
    const f = gateway(changed);
    await saveAccount(account(), fieldsOf(changed), f);
    expect(sent(f).map(([method, url]) => [method, url])).toEqual([
      ["PUT", `/api/budget/accounts/${id(1)}`],
      ["PUT", `/api/ingest/bank-mail-settings/${id(1)}`],
    ]);
  });

  it("reports the ingest refusal of a stored account without echoing the body", async () => {
    const changed = account({ mailSender: "who@bank.example" });
    const f = gateway(
      changed,
      json(422, { ok: false, error: { code: "unknown_sender", details: { field: "x" } } }),
    );
    expect(await saveAccount(account(), fieldsOf(changed), f)).toMatchObject({
      stored: true,
      errorKey: "budget.sheet.accounts.error.unknown_sender",
    });
  });

  it("posts a new account and refuses an incomplete one before sending", async () => {
    const f = gateway(account());
    const fields = { ...fieldsOf(account()), number: "9990000101" };
    await saveAccount(undefined, fields, f);
    expect(sent(f)[0]?.slice(0, 2)).toEqual(["POST", "/api/budget/accounts"]);
    expect(sent(f)[0]?.[2]).toMatchObject({ accountNumber: "9990000101" });
    expect(accountProblem(undefined, NEW_FIELDS)).toBe("name");
    expect(accountProblem(penalty, fieldsOf(penalty))).toBe("mailSender");
    expect(accountProblem(account(), fieldsOf(account()))).toBeNull();
    expect(accountProblem(undefined, fieldsOf(account()))).toBe("number");
  });

  it("maps refusals of delete and test to locale keys", async () => {
    const refuse = (status: number, code: string) =>
      vi.fn(async () => json(status, { ok: false, error: { code } }));
    expect(await deleteAccount(id(1), refuse(409, "budget.account_holds_categories"))).toBe(
      "budget.sheet.accounts.error.account_holds_categories",
    );
    expect(await testAccount(id(1), "a@b.example", setting(), refuse(404, "not_found"))).toBe(
      "budget.sheet.accounts.error.not_found",
    );
  });

  it("saves the mail setting before a test when ingest has none", async () => {
    const f = gateway(account());
    expect(await testAccount(id(1), "alerts@bank.example", undefined, f)).toBeNull();
    expect(sent(f).map(([method, url]) => [method, url])).toEqual([
      ["PUT", `/api/ingest/bank-mail-settings/${id(1)}`],
      ["POST", `/api/ingest/bank-mail-settings/${id(1)}/test`],
    ]);
  });
});

describe("edits while a write runs", () => {
  const stored = fieldsOf(account({ name: "A" }));
  const sent = { ...stored, name: "B" };

  it("drops a value typed back to the stored one only when nothing is being sent", () => {
    expect(editAccount({ name: "B" }, stored, undefined, "name", "A")).toBeUndefined();
    expect(editAccount({ name: "B" }, stored, sent, "name", "A")).toEqual({ name: "A" });
  });

  it("keeps after a save only what differs from what was sent", () => {
    expect(unsaved({ name: "A" }, sent)).toEqual({ name: "A" });
    expect(unsaved({ name: "B" }, sent)).toBeUndefined();
    expect(unsaved(undefined, sent)).toBeUndefined();
  });
});

describe("a test read that budget does not confirm", () => {
  const unconfirmed = account({ emailNotificationsConfirmed: false });

  it("counts as not sent and offers the test again", () => {
    expect(mailState(fieldsOf(unconfirmed), setting(), false)).toEqual({
      kind: "not_sent",
      ok: false,
    });
    const html = panel({ accounts: [unconfirmed] });
    expect(html).toContain("Test not sent yet");
    expect(html).toContain("I have sent a test transfer, read the email");
  });

  it("is read again until budget confirms, as a waiting test is", () => {
    expect(awaitsMail([setting()], [account()])).toBe(false);
    expect(awaitsMail([setting()], [unconfirmed])).toBe(true);
    expect(awaitsMail([setting({ testState: "waiting" })], [account()])).toBe(true);
  });
});

const fundingRow = (requiredVnd: number, funded: boolean): FundingAccount => ({
  bankAccountId: id(1),
  name: "Spending account",
  code: "CT",
  requiredVnd,
  memo: "MW-F-C04-CT",
  funded,
});
const pendingRow = fundingRow(1_000_000, false);
const fundedRow = fundingRow(1_000_000, true);
const signedAt = "2026-12-20T00:00:00.000Z";

describe("waiting for a transfer receipt", () => {
  it.each([
    [
      "awaiting_funds, one unfunded row",
      "awaiting_funds",
      undefined,
      [fundedRow, pendingRow],
      true,
    ],
    ["all funded", "awaiting_funds", undefined, [fundedRow, fundedRow], false],
    ["only a zero-amount row unfunded", "awaiting_funds", undefined, [fundingRow(0, false)], false],
    ["no rows", "awaiting_funds", undefined, [], false],
    ["signed draft", "draft", signedAt, [pendingRow], true],
    ["unsigned draft", "draft", undefined, [pendingRow], false],
    ["running with an unfunded row", "running", signedAt, [pendingRow], false],
    ["closing", "closing", signedAt, [pendingRow], false],
    ["closed", "closed", signedAt, [pendingRow], false],
  ] as const)("%s", (_name, state, signed, rows, expected) => {
    expect(awaitsFunding({ state, ...(signed && { signedAt: signed }) }, rows)).toBe(expected);
  });

  it.each([
    ["every row funded", "awaiting_funds", [fundedRow, fundedRow], true],
    ["only zero-amount rows left", "awaiting_funds", [fundedRow, fundingRow(0, false)], true],
    ["one row still pending", "awaiting_funds", [fundedRow, pendingRow], false],
    ["no rows", "awaiting_funds", [], false],
    ["signed draft", "draft", [fundedRow], false],
    ["unsigned draft", "draft", [fundedRow], false],
    ["running", "running", [fundedRow], false],
    ["closing", "closing", [fundedRow], false],
    ["closed", "closed", [fundedRow], false],
  ] as const)("reads the sheet again: %s", (name, state, rows, expected) => {
    const signed = name === "signed draft" ? { signedAt } : {};
    expect(rereadsSheet({ state, ...signed }, rows)).toBe(expected);
  });
});

describe("a background read of the sheet", () => {
  const waiting: SheetData = { ...sheet, cycle: { ...sheet.cycle, state: "awaiting_funds" } };
  const running: SheetData = { ...sheet, cycle: { ...sheet.cycle, state: "running" } };
  const ready = (data: SheetData) => ({ status: "ready", data }) as const;

  it.each([
    ["failed", true, { status: "error" }, true],
    ["found no cycle", true, { status: "empty" }, true],
    ["found no next draft", true, { status: "no_next" }, true],
    ["found the same state", true, ready(waiting), true],
    ["found the cycle opened", true, ready(running), false],
  ] as const)("keeps the shown sheet when it %s", (_name, background, result, expected) => {
    expect(keepsSheet(background, waiting, result)).toBe(expected);
  });

  it.each([
    ["a failure", { status: "error" }],
    ["the same state", ready(waiting)],
  ] as const)("a read after a write applies %s", (_name, result) => {
    expect(keepsSheet(false, waiting, result)).toBe(false);
  });
});

describe("messages after a queued write", () => {
  const done = (outcome: object, shown = true) => ({
    shown,
    outcome: { note: null, errorKey: null, ...outcome },
  });

  it("leaves the last refusal when the write had nothing to send", () => {
    expect(messagesAfter(done({ idle: true }))).toBeNull();
    expect(messagesAfter(done({}))).toEqual({ note: null, errorKey: null });
    expect(messagesAfter(done({ errorKey: "k", note: { key: "n" } }, false))).toEqual({
      note: null,
      errorKey: "k",
    });
  });
});

describe("reads of the account data", () => {
  const deferred = () => {
    const pending: ((v: string) => void)[] = [];
    const load = () => new Promise<string>((resolve) => pending.push(resolve));
    return { pending, load };
  };

  it("resolves a superseded read only once the newer one is applied", async () => {
    const { pending, load } = deferred();
    const applied: string[] = [];
    const reader = createLatestReader(load, (_arg: string, v: string) => applied.push(v));
    let first = false;
    const a = reader.read("current").then(() => (first = true));
    const b = reader.read("current");
    expect(reader.busy()).toBe(true);
    pending[0]!("old");
    await new Promise((r) => setTimeout(r));
    expect(first).toBe(false);
    pending[1]!("new");
    await Promise.all([a, b]);
    expect(applied).toEqual(["new"]);
    expect(reader.busy()).toBe(false);
  });

  it("keeps the panel after a failed poll, and shows other failures", () => {
    const data = { accounts: [], settings: [], address: "a", funding: [] };
    const prev = { cycle: "current" as const, data };
    expect(nextLoaded(prev, "current", null, true)).toBe(prev);
    expect(nextLoaded(prev, "current", null, false)).toEqual({ cycle: "current", data: null });
    expect(nextLoaded(prev, "next", null, true)).toEqual({ cycle: "next", data: null });
  });
});

const noop = () => {};
const panel = (over: Partial<AccountsPanelProps> = {}) =>
  renderToStaticMarkup(
    createElement(AccountsPanel, {
      locale: "en",
      sheet,
      accounts: [account(), penalty],
      settings: [setting()],
      address: "u-1@in.example.test",
      memos: [funding()],
      drafts: [],
      edits: {},
      openRows: new Set<string>(),
      busy: false,
      onToggle: noop,
      onField: noop,
      onDelete: noop,
      onTest: noop,
      onAdd: noop,
      ...over,
    }),
  );
const count = (html: string, text: string) => html.split(text).length - 1;

describe("AccountsPanel", () => {
  it("shows each card with its bank-mail settings and test state", () => {
    const html = panel();
    expect(html).toContain("Spending account · Vietcombank · Spending");
    expect(html).toContain("Penalty savings · Penalty savings");
    expect(html).toContain("Food, Transport");
    expect(html).toContain("Manages no category yet");
    expect(html).toContain("7.600.000 ₫");
    expect(html).toContain("******0101");
    expect(html).toContain('value="alerts@bank.example"');
    expect(html).toContain('value="Transfer receipt"');
    expect(html).toContain('value="MW-F-C04-CT"');
    expect(html).toContain("Test email read");
    expect(html).toContain("Not complete yet");
    expect(html).toContain("u-1@in.example.test");
    expect(html).toContain('aria-label="Account list, scroll to see more"');
    expect(html).toContain("max-height:620px");
  });

  it("locks every row until it is opened", () => {
    const html = panel();
    expect(count(html, 'aria-pressed="false"')).toBe(2);
    expect(count(html, "disabled")).toBeGreaterThanOrEqual(16);
    expect(panel({ openRows: new Set([id(1)]) })).toContain('aria-pressed="true"');
  });

  it("offers the test only while the mail is filled and not read", () => {
    expect(panel()).not.toContain(en["onboarding.mail.test.action"]);
    expect(panel({ settings: [] })).toContain("I have sent a test transfer, read the email");
    const waiting = panel({ settings: [setting({ testState: "waiting" })] });
    expect(waiting).toContain("I am waiting for the bank&#x27;s email.");
    const failed = panel({
      settings: [setting({ testState: "failed", testHint: "check_sender" })],
    });
    expect(failed).toContain(en["onboarding.mail.test.failed"]);
    expect(failed).toContain("Check the bank email address.");
    expect(failed).not.toContain("task 2");
  });

  it("shows the total funded pill and a draft card", () => {
    expect(panel()).toContain("Total funded 7.600.000 ₫, matches the cycle total");
    const off = panel({ sheet: { ...sheet, cycle: { ...sheet.cycle, totalVnd: 8_000_000 } } });
    expect(off).toContain("does not match the cycle total 8.000.000 ₫");
    const draft = panel({
      accounts: [],
      drafts: [{ key: "new-1", fields: { ...NEW_FIELDS, name: "New account" } }],
      openRows: new Set(["new-1"]),
    });
    expect(draft).toContain("New account · no bank chosen · Spending");
    expect(panel({ accounts: [] })).toContain("Add account");
  });

  it("keeps an unlisted bank as an extra option and leaves it out of the title", () => {
    const html = panel();
    expect(html).toMatch(/<option value="970400" selected="">970400<\/option>/);
  });

  it("speaks Vietnamese", () => {
    const html = panel({ locale: "vi" });
    expect(html).toContain("Cấp mỗi chu kỳ (tự tính)");
    expect(html).toContain("Đã đọc được thư thử");
  });
});

const transfers = (over: Partial<TransfersPanelProps> = {}) =>
  renderToStaticMarkup(
    createElement(TransfersPanel, {
      locale: "en",
      sheet,
      cycle: "current",
      accounts: [account(), penalty],
      rows: [funding(), funding({ bankAccountId: id(2), requiredVnd: 0, name: "Zero" })],
      hidden: new Set<string>(),
      onToggleQr: noop,
      ...over,
    }),
  );

describe("TransfersPanel", () => {
  it("gives each row its VietQR code", () => {
    const html = transfers();
    expect(html).toContain("Transfer list · cycle 16/11 – 13/12");
    expect(html).toContain("Transfer into Spending account");
    expect(html).toContain("Vietcombank · account number ******0101 · Spending");
    expect(html).toContain("Memo code: MW-F-C04-CT");
    expect(html).toMatch(/<img[^>]*src="data:image\//);
    expect(html).toContain(
      "VietQR code to transfer 7.600.000 ₫ to Vietcombank, account number ******0101, memo MW-F-C04-CT",
    );
    expect(html).toContain("Confirmed by receipt");
    expect(html).toContain("Hide QR code");
    expect(html).toContain("All accounts are funded");
    expect(html).not.toContain("Transfer into Zero");
    expect(html).toContain("max-height:420px");
  });

  it("hides the QR code on request", () => {
    const html = transfers({ hidden: new Set([id(1)]) });
    expect(html).not.toContain("<img");
    expect(html).toContain("Show QR code");
  });

  it("shows waiting, a missing destination and an unsigned next cycle", () => {
    const waiting = transfers({ rows: [funding({ funded: false })] });
    expect(waiting).toContain("Waiting for your transfer");
    expect(waiting).toContain("List built, waiting for your transfers");
    const bare = funding({ funded: false });
    delete bare.qrPayload;
    expect(transfers({ rows: [bare] })).toContain("Bank or account number missing");
    const next = transfers({
      rows: [bare],
      cycle: "next",
      sheet: { ...sheet, cycle: { ...sheet.cycle, state: "draft" } },
    });
    expect(next).toContain("Not built yet, waiting for the commitment");
    expect(next).toContain("The list is built after you sign the commitment");
    expect(next).not.toContain("Bank or account number missing");
    expect(next).not.toContain("QR code</button>");
  });

  it("colours the pill of a built list and not of an unbuilt one", () => {
    const pill = (html: string) =>
      /class="bsheet-check bsheet-start" data-ok="(\w+)"/.exec(html)?.[1];
    const rows = [funding({ funded: false })];
    const draft = { ...sheet, cycle: { ...sheet.cycle, state: "draft" as const } };
    const signed = {
      ...draft,
      cycle: { ...draft.cycle, signedAt: "2026-12-10T01:00:00.000Z" },
    };
    expect(pill(transfers({ rows, cycle: "next", sheet: signed }))).toBe("true");
    expect(pill(transfers({ rows, cycle: "next", sheet: draft }))).toBe("false");
    expect(pill(transfers({ rows }))).toBe("true");
  });

  it("draws the QR toggle as an outline button that still says whether it is pressed", () => {
    expect(transfers()).toMatch(/class="bsheet-btn2 bsheet-qr-btn" aria-pressed="true"/);
    const css = readFileSync(new URL("../app/budget-sheet.css", import.meta.url), "utf8");
    expect(css).toMatch(
      /\.bsheet-btn2\.bsheet-qr-btn\[aria-pressed="true"\] \{\s*background: var\(--mw-color-surface\);\s*color: var\(--mw-color-primary\);/,
    );
  });

  it("frees the amount's width on narrow screens, as the artboard does", () => {
    const css = readFileSync(new URL("../app/budget-sheet.css", import.meta.url), "utf8");
    expect(css).toMatch(
      /@media \(max-width: 820px\) \{\s*\.bsheet-transfer-amount \{\s*min-width: 0;/,
    );
  });

  it("names an unlisted bank by its BIN in the QR text", () => {
    const html = transfers({ accounts: [account({ bankBin: "970400" })] });
    expect(html).toContain("VietQR code to transfer 7.600.000 ₫ to 970400, account number");
    expect(html).not.toContain("No bank chosen");
    expect(transfers({ accounts: [] })).toContain("to No bank chosen,");
  });

  it("shows only the pill without rows", () => {
    const html = transfers({ rows: [] });
    expect(html).toContain("All accounts are funded");
    expect(html).not.toContain("Transfer into");
  });

  it("has every new key in both locales", () => {
    const keys = Object.keys(en).filter((k) => /^budget\.sheet\.(accounts|transfers)\./.test(k));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(vi_).toHaveProperty([k]);
  });
});
