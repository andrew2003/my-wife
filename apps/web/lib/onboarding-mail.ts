import {
  ACCOUNT_CODE_PATTERN,
  BankAccountListResponseSchema,
  BankAccountResponseSchema,
  BankMailSettingListResponseSchema,
  BankMailSettingResponseSchema,
  BANKS,
  CompleteOnboardingStepResponseSchema,
  ConsentGrantResponseSchema,
  CreateBankAccountRequestSchema,
  ForwardingAddressResponseSchema,
  ForwardingPendingResponseSchema,
  UpdateBankAccountRequestSchema,
  type BankAccountView,
  type BankMailSetting,
  type BankMailTestHint,
  type BankMailTestState,
  type CompleteOnboardingStepRequestSchema,
  type ConsentRequestSchema,
  type SaveBankMailSettingRequestSchema,
} from "@my-wife/contracts";
import type { z } from "zod";
import { missingCount, type OnboardingStep, type SetupProgress } from "./onboarding";
import { CONSENT_TEXT_VERSION } from "./privacy";

/** First-time setup step 4 (bank mail): drafts of the accounts, checks and gateway calls. */

export type { BankAccountView };

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type AccountKind = BankAccountView["kind"];

/** The select value of a bank that is not in the list. */
export const OTHER_BANK = "other";

/** One tab of task 2: what is typed, and what budget has stored. */
export interface AccountDraft {
  /** Stable for the life of the screen, so a tab keeps its place when it is saved. */
  key: string;
  /** Null until budget has stored the account. */
  id: string | null;
  kind: AccountKind;
  /** A BIN of `BANKS`, or `OTHER_BANK`. */
  bank: string;
  bankName: string;
  name: string;
  code: string;
  /** Typed digits; empty keeps the stored number. */
  number: string;
  holder: string;
  sender: string;
  subject: string;
  /** Empty until stored. */
  maskedNumber: string;
  /** Issued by budget; empty without one. */
  fundingCode: string;
}
export type DraftField =
  "bank" | "kind" | "bankName" | "name" | "code" | "number" | "holder" | "sender" | "subject";
export interface Alert {
  /** Locale key. */
  key: string;
  field?: DraftField;
}

/** Keys of the tabs the user adds start with this. */
export const ADDED_KEY = "added-";

/** The kinds first-time setup asks for, in the order of the first two tabs. */
const REQUIRED_KINDS = ["penalty_savings", "spending"] as const;

export function newDraft(key: string, kind: AccountKind, bank = BANKS[0]!.bin): AccountDraft {
  return {
    key,
    id: null,
    kind,
    bank,
    bankName: "",
    name: "",
    code: "",
    number: "",
    holder: "",
    sender: "",
    subject: "",
    maskedNumber: "",
    fundingCode: "",
  };
}

function savedDraft(account: BankAccountView): AccountDraft {
  return {
    ...newDraft(account.id, account.kind),
    id: account.id,
    bank: BANKS.some((b) => b.bin === account.bankBin) ? account.bankBin : OTHER_BANK,
    name: account.name,
    code: account.code,
    holder: account.holderName,
    sender: account.mailSender,
    subject: account.mailSubjectKeyword,
    maskedNumber: account.accountNumberMasked,
    fundingCode: account.fundingCode ?? "",
  };
}

/** The bin of the setup answer, when its name is in the list. */
function bankNamed(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const wanted = name.trim().toLowerCase();
  return BANKS.find((b) => b.name.toLowerCase() === wanted)?.bin;
}

/**
 * The tabs on arrival: the stored accounts, then an empty one for each required kind that has
 * none. The setup answer picks the bank of the very first account.
 */
export function initialDrafts(accounts: BankAccountView[], firstBank: unknown): AccountDraft[] {
  const drafts = accounts.map(savedDraft);
  for (const kind of REQUIRED_KINDS) {
    if (drafts.some((d) => d.kind === kind)) continue;
    const bank = drafts.length === 0 ? bankNamed(firstBank) : undefined;
    drafts.push(newDraft(`new-${kind}`, kind, bank));
  }
  return drafts;
}

export function draftFilled(d: AccountDraft): boolean {
  const texts = [d.name, d.code, d.number || d.maskedNumber, d.holder, d.sender, d.subject];
  if (d.bank === OTHER_BANK) texts.push(d.bankName);
  return texts.every((v) => v.trim() !== "");
}

export function accountStatus(drafts: readonly AccountDraft[]) {
  if (!drafts.some((d) => d.kind === "penalty_savings")) return "penaltyMissing" as const;
  if (!drafts.some((d) => d.kind === "spending")) return "spendingMissing" as const;
  return drafts.every(draftFilled) ? ("complete" as const) : ("fieldMissing" as const);
}

const alertKey = (name: string) => `onboarding.mail.alert.${name}`;
const SAVE_ALERT: Alert = { key: alertKey("save") };

/** What can be refused before anything is sent. */
export function draftProblem(d: AccountDraft): Alert | null {
  if (d.bank === OTHER_BANK) return { key: alertKey("otherBank"), field: "bank" };
  if (!ACCOUNT_CODE_PATTERN.test(d.code.trim())) {
    return { key: alertKey("codeInvalid"), field: "code" };
  }
  if (
    d.number !== "" &&
    !UpdateBankAccountRequestSchema.shape.accountNumber.safeParse(d.number).success
  ) {
    return { key: alertKey("number"), field: "number" };
  }
  return null;
}

const sameSender = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const EDITABLE = [
  "kind",
  "bank",
  "bankName",
  "name",
  "code",
  "number",
  "holder",
  "sender",
  "subject",
] as const;

/** Whether a full tab differs from what budget stores, or ingest has no settings for it. */
export function needsSaving(
  draft: AccountDraft,
  stored: AccountDraft | undefined,
  setting: BankMailSetting | undefined,
): boolean {
  if (!draftFilled(draft)) return false;
  if (!stored || EDITABLE.some((field) => draft[field] !== stored[field])) return true;
  return !setting || !sameSender(setting.senderAddress, draft.sender);
}

async function request(
  doFetch: FetchLike,
  method: "GET" | "POST" | "PUT",
  url: string,
  body?: unknown,
): Promise<unknown> {
  try {
    const res = await doFetch(url, {
      method,
      cache: "no-store",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return await res.json();
  } catch {
    return null;
  }
}

/** The answer in the shape of its contract schema, or null when it has another shape. */
async function call<T>(
  schema: { safeParse(body: unknown): { success: true; data: T } | { success: false } },
  doFetch: FetchLike,
  method: "GET" | "POST" | "PUT",
  url: string,
  body?: unknown,
): Promise<T | null> {
  const parsed = schema.safeParse(await request(doFetch, method, url, body));
  return parsed.success ? parsed.data : null;
}

/** Contract field names, as the tab names them. */
const FIELDS: Record<string, DraftField> = {
  kind: "kind",
  name: "name",
  code: "code",
  bankBin: "bank",
  accountNumber: "number",
  holderName: "holder",
  mailSender: "sender",
  mailSubjectKeyword: "subject",
  senderAddress: "sender",
};
const REFUSALS: Record<string, string> = {
  "budget.account_code_invalid": "codeInvalid",
  "budget.account_code_reserved": "codeReserved",
  "budget.account_code_taken": "codeTaken",
  "budget.account_locked": "locked",
  "budget.account_invalid": "invalid",
  "budget.cycle_not_found": "noCycle",
  unknown_sender: "unknownSender",
};

function refusal(error: { code: string; details?: Record<string, unknown> } | undefined): Alert {
  const name = error && REFUSALS[error.code];
  if (!name) return SAVE_ALERT;
  const field = FIELDS[String(error.details?.field)];
  return { key: alertKey(name), ...(field ? { field } : {}) };
}

type SettingResult = { ok: true; setting: BankMailSetting } | { ok: false; alert: Alert };

async function saveSetting(
  accountId: string,
  sender: string,
  doFetch: FetchLike,
): Promise<SettingResult> {
  const body: z.infer<typeof SaveBankMailSettingRequestSchema> = {
    senderAddress: sender.trim(),
    expectMail: true,
  };
  const url = `/api/ingest/bank-mail-settings/${encodeURIComponent(accountId)}`;
  const answer = await call(BankMailSettingResponseSchema, doFetch, "PUT", url, body);
  if (!answer) return { ok: false, alert: SAVE_ALERT };
  return answer.ok
    ? { ok: true, setting: answer.data }
    : { ok: false, alert: refusal(answer.error) };
}

export type SaveResult =
  | { ok: true; account: BankAccountView; setting: BankMailSetting }
  /** `account` is set when budget stored it but ingest refused the mail settings. */
  | { ok: false; account?: BankAccountView; alert: Alert };

/** Stores the account in budget, then its mail settings in ingest, from the one sender input. */
export async function saveAccount(
  d: AccountDraft,
  doFetch: FetchLike = fetch,
): Promise<SaveResult> {
  const problem = draftProblem(d);
  if (problem) return { ok: false, alert: problem };
  const values = {
    kind: d.kind,
    name: d.name,
    code: d.code.trim().toUpperCase(),
    bankBin: d.bank,
    ...(d.number ? { accountNumber: d.number } : {}),
    holderName: d.holder,
    mailSender: d.sender,
    mailSubjectKeyword: d.subject,
  };
  const body = (d.id ? UpdateBankAccountRequestSchema : CreateBankAccountRequestSchema).safeParse(
    values,
  );
  if (!body.success) {
    const field = FIELDS[String(body.error.issues[0]?.path[0])];
    return { ok: false, alert: { key: alertKey("invalid"), ...(field ? { field } : {}) } };
  }
  const url = d.id ? `/api/budget/accounts/${encodeURIComponent(d.id)}` : "/api/budget/accounts";
  const answer = await call(
    BankAccountResponseSchema,
    doFetch,
    d.id ? "PUT" : "POST",
    url,
    body.data,
  );
  if (!answer) return { ok: false, alert: SAVE_ALERT };
  if (!answer.ok) return { ok: false, alert: refusal(answer.error) };
  const { account } = answer.data;
  const saved = await saveSetting(account.id, d.sender, doFetch);
  return saved.ok
    ? { ok: true, account, setting: saved.setting }
    : { ok: false, account, alert: saved.alert };
}

/** Starts the test read of a stored account, saving its mail settings first when they are stale. */
export async function startAccountTest(
  d: AccountDraft,
  setting: BankMailSetting | undefined,
  doFetch: FetchLike = fetch,
): Promise<SettingResult> {
  const id = d.id ?? "";
  if (!setting || !sameSender(setting.senderAddress, d.sender)) {
    const saved = await saveSetting(id, d.sender, doFetch);
    if (!saved.ok) return saved;
  }
  const url = `/api/ingest/bank-mail-settings/${encodeURIComponent(id)}/test`;
  const answer = await call(BankMailSettingResponseSchema, doFetch, "POST", url);
  return answer?.ok
    ? { ok: true, setting: answer.data }
    : { ok: false, alert: { key: alertKey("test") } };
}

export interface BankMail {
  accounts: BankAccountView[];
  settings: BankMailSetting[];
  address: string;
  /** Gmail's confirmation code; null until its mail arrives and after it expires. */
  code: string | null;
}

export async function readSettings(doFetch: FetchLike = fetch): Promise<BankMailSetting[] | null> {
  const answer = await call(
    BankMailSettingListResponseSchema,
    doFetch,
    "GET",
    "/api/ingest/bank-mail-settings",
  );
  return answer?.ok ? answer.data.settings : null;
}

/** Undefined when the code cannot be read. */
export async function readCode(doFetch: FetchLike = fetch): Promise<string | null | undefined> {
  const answer = await call(
    ForwardingPendingResponseSchema,
    doFetch,
    "GET",
    "/api/ingest/forwarding/pending",
  );
  return answer?.ok ? answer.data.pendingConfirmationCode : undefined;
}

/** Everything step 4 reads besides progress and settings, or null when any read fails. */
export async function loadBankMail(doFetch: FetchLike = fetch): Promise<BankMail | null> {
  const [accounts, settings, address, code] = await Promise.all([
    call(BankAccountListResponseSchema, doFetch, "GET", "/api/budget/accounts"),
    readSettings(doFetch),
    call(ForwardingAddressResponseSchema, doFetch, "GET", "/api/ingest/forwarding/address"),
    readCode(doFetch),
  ]);
  if (!accounts?.ok || !settings || !address?.ok || code === undefined) return null;
  return { accounts: accounts.data.accounts, settings, address: address.data.address, code };
}

/** One of the user's own statements of step 4. */
export async function recordStatement(
  step: Extract<OnboardingStep, "receipt_email_commitment" | "forwarding_confirmation">,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  const body: z.infer<typeof CompleteOnboardingStepRequestSchema> = { step, skipped: false };
  const answer = await call(
    CompleteOnboardingStepResponseSchema,
    doFetch,
    "POST",
    "/api/onboarding/steps",
    body,
  );
  return answer?.ok === true;
}

/** Committing agrees to the bank mail being received and read (ADR 0074, Q-0026). */
export async function commitReceiptEmail(
  doFetch: FetchLike = fetch,
): Promise<{ ok: true } | { ok: false; errorKey: string }> {
  const failed = { ok: false, errorKey: "onboarding.error.save" } as const;
  for (const kind of ["email", "bank"] as const) {
    const body: z.infer<typeof ConsentRequestSchema> = {
      kind,
      textVersion: CONSENT_TEXT_VERSION,
    };
    const answer = await call(ConsentGrantResponseSchema, doFetch, "POST", "/api/consents", body);
    if (!answer) return failed;
    if (!answer.ok) {
      return answer.error.code === "identity.consent_text_outdated"
        ? { ok: false, errorKey: alertKey("consentOutdated") }
        : failed;
    }
  }
  return (await recordStatement("receipt_email_commitment", doFetch)) ? { ok: true } : failed;
}

export interface MailDone {
  commit: boolean;
  accounts: boolean;
  forwarding: boolean;
  test: boolean;
}

/** Whether a tab added with "+ Add account" holds nothing and budget has not stored it. */
function isEmptyExtra(d: AccountDraft): boolean {
  const typed = [d.bankName, d.name, d.code, d.number, d.holder, d.sender, d.subject];
  return d.id === null && d.key.startsWith(ADDED_KEY) && typed.every((v) => v.trim() === "");
}

/** The tabs after the one of `left` is left: an unused extra tab goes, having no delete control. */
export function dropEmptyTab(drafts: readonly AccountDraft[], left: string): AccountDraft[] {
  return drafts.filter((d) => d.key !== left || !isEmptyExtra(d));
}

const hasOpenTab = (drafts: readonly AccountDraft[] | undefined) =>
  drafts?.some((d) => !draftFilled(d)) ?? false;

/** The rings as drawn: the accounts task also waits for every listed tab to be complete. */
export function tasksDone(
  items: SetupProgress["items"],
  drafts: readonly AccountDraft[] | undefined,
): MailDone {
  const done = mailDone(items);
  return { ...done, accounts: done.accounts && !hasOpenTab(drafts) };
}

/** The required items left in step 4, with the accounts task reopened by an incomplete tab. */
export function itemsLeft(
  missing: readonly OnboardingStep[],
  drafts: readonly AccountDraft[] | undefined,
): number {
  const reopened = hasOpenTab(drafts) && !missing.includes("bank_accounts");
  return missingCount(4, missing) + (reopened ? 1 : 0);
}

/** The rings of the four tasks. */
export function mailDone(items: SetupProgress["items"]): MailDone {
  const done = (step: OnboardingStep) =>
    items.some((item) => item.step === step && item.status === "done");
  return {
    commit: done("receipt_email_commitment"),
    accounts: done("bank_accounts"),
    forwarding: done("forwarding_confirmation"),
    test: done("mail_forwarding"),
  };
}

/**
 * The funding code of the account as recognised in the memo of the test mail. Banks change case
 * and drop or replace the separators. The memo is untrusted email text, so only the issued code
 * itself is ever shown.
 */
export function recognisedCode(memo: string | undefined, fundingCode: string): string | undefined {
  const parts = fundingCode.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!memo || parts.length === 0) return undefined;
  const pattern = `(?<![A-Za-z0-9])${parts.join("[^A-Za-z0-9]?")}(?![A-Za-z0-9])`;
  return new RegExp(pattern, "i").test(memo) ? fundingCode : undefined;
}

/** A confirmation code of digits only, in groups of three from the right. */
export function groupedCode(code: string): string {
  return /^\d+$/.test(code) ? code.replace(/\B(?=(\d{3})+$)/g, " ") : code;
}

export interface TestRow {
  key: string;
  kind: AccountKind;
  bank: string;
  last4: string;
  state: BankMailTestState;
  hint?: BankMailTestHint;
  /** The account's funding code, when the memo of the test mail carries it. */
  code?: string;
  dkim: boolean;
}

/** One row per stored account, for the states and the result box of task 4. */
export function testRows(
  drafts: readonly AccountDraft[],
  settings: readonly BankMailSetting[],
): TestRow[] {
  return drafts.flatMap((d) => {
    if (!d.id) return [];
    const s = settings.find((x) => x.bankAccountId === d.id);
    const code = recognisedCode(s?.testReadMemo, d.fundingCode);
    return [
      {
        key: d.key,
        kind: d.kind,
        bank: BANKS.find((b) => b.bin === d.bank)?.name ?? d.bankName,
        last4: d.maskedNumber.slice(-4),
        state: s?.testState ?? "never_tested",
        ...(s?.testHint ? { hint: s.testHint } : {}),
        ...(code ? { code } : {}),
        dkim: s?.dkimVerified === true,
      },
    ];
  });
}
