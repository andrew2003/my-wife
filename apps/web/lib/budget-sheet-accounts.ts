/** Bank accounts and the transfer list of the budget sheet: reads, checks and gateway writes. */
import {
  BankAccountListResponseSchema,
  BankAccountResponseSchema,
  BankMailSettingListResponseSchema,
  BankMailSettingResponseSchema,
  BudgetFundingResponseSchema,
  CreateBankAccountRequestSchema,
  DeleteBankAccountResponseSchema,
  ForwardingAddressResponseSchema,
  UpdateBankAccountRequestSchema,
  type BankAccountView,
  type BankMailSetting,
  type BankMailTestHint,
  type FundingAccount,
  type SaveBankMailSettingRequestSchema,
} from "@my-wife/contracts";
import type { z } from "zod";
import type { CycleKey, SheetData } from "./budget-sheet";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AccountFields {
  name: string;
  code: string;
  kind: BankAccountView["kind"];
  bankBin: string;
  /** A newly typed number; empty keeps the stored one. */
  number: string;
  holderName: string;
  mailSender: string;
  mailSubjectKeyword: string;
}
export type AccountField = keyof AccountFields;

export const NEW_FIELDS: AccountFields = {
  name: "",
  code: "",
  kind: "spending",
  bankBin: "",
  number: "",
  holderName: "",
  mailSender: "",
  mailSubjectKeyword: "",
};

export const fieldsOf = (a: BankAccountView): AccountFields => ({
  name: a.name,
  code: a.code,
  kind: a.kind,
  bankBin: a.bankBin,
  number: "",
  holderName: a.holderName,
  mailSender: a.mailSender,
  mailSubjectKeyword: a.mailSubjectKeyword,
});

export interface AccountData {
  accounts: BankAccountView[];
  settings: BankMailSetting[];
  /** The user's forwarding address. */
  address: string;
  /** The funding rows of the viewed cycle. */
  funding: FundingAccount[];
}

interface Answer {
  status: number;
  body: unknown;
}

async function request(
  doFetch: FetchLike,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
): Promise<Answer> {
  try {
    const res = await doFetch(url, {
      method,
      cache: "no-store",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  } catch {
    return { status: 0, body: null };
  }
}

interface Schema<T> {
  safeParse(body: unknown): { success: true; data: T } | { success: false };
}

/** The body in the shape of its contract schema, or null when it has another shape. */
function parse<T>(schema: Schema<T>, answer: Answer): T | null {
  const parsed = schema.safeParse(answer.body);
  return parsed.success ? parsed.data : null;
}

/** Null when any read fails. An unsigned current cycle has no transfer list yet. */
export async function loadAccountData(
  cycle: CycleKey,
  doFetch: FetchLike = fetch,
): Promise<AccountData | null> {
  const get = (url: string) => request(doFetch, "GET", url);
  const [accountsRaw, settingsRaw, addressRaw, fundingRaw] = await Promise.all([
    get("/api/budget/accounts"),
    get("/api/ingest/bank-mail-settings"),
    get("/api/ingest/forwarding/address"),
    get(`/api/budget/funding${cycle === "next" ? "?cycle=next" : ""}`),
  ]);
  const accounts = parse(BankAccountListResponseSchema, accountsRaw);
  const settings = parse(BankMailSettingListResponseSchema, settingsRaw);
  const address = parse(ForwardingAddressResponseSchema, addressRaw);
  const funding = parse(BudgetFundingResponseSchema, fundingRaw);
  if (!accounts?.ok || !settings?.ok || !address?.ok || !funding) return null;
  const unsigned =
    !funding.ok &&
    fundingRaw.status === 409 &&
    funding.error.code === "budget.cycle_not_awaiting_funds";
  if (!funding.ok && !unsigned) return null;
  return {
    accounts: accounts.data.accounts,
    settings: settings.data.settings,
    address: address.data.address,
    funding: funding.ok ? funding.data.accounts : [],
  };
}

export type MailState =
  | { kind: "read"; ok: true }
  | { kind: "incomplete" | "not_sent" | "waiting"; ok: false }
  | { kind: "failed"; ok: false; hint?: BankMailTestHint };

const sameSender = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * `confirmed` is budget's word that the mail of this account was proven. A change of bank or
 * number takes it back while ingest may still say `read`, so the test has to be sent again.
 */
export function mailState(
  fields: AccountFields,
  setting: BankMailSetting | undefined,
  confirmed?: boolean,
): MailState {
  if (!fields.mailSender.trim() || !fields.mailSubjectKeyword.trim()) {
    return { kind: "incomplete", ok: false };
  }
  if (!setting || !sameSender(setting.senderAddress, fields.mailSender)) {
    return { kind: "not_sent", ok: false };
  }
  switch (setting.testState) {
    case "read":
      return confirmed === false ? { kind: "not_sent", ok: false } : { kind: "read", ok: true };
    case "waiting":
      return { kind: "waiting", ok: false };
    case "failed":
      return { kind: "failed", ok: false, ...(setting.testHint && { hint: setting.testHint }) };
    default:
      return { kind: "not_sent", ok: false };
  }
}

/** The body of the create or update route; a number is sent only when one was typed. */
function writeBody(stored: BankAccountView | undefined, fields: AccountFields) {
  const { number, ...rest } = fields;
  const schema = stored ? UpdateBankAccountRequestSchema : CreateBankAccountRequestSchema;
  return schema.safeParse({ ...rest, ...(number ? { accountNumber: number } : {}) });
}

/** The first field that keeps the account from being saved, or null when it can be sent. */
export function accountProblem(
  stored: BankAccountView | undefined,
  fields: AccountFields,
): AccountField | null {
  const body = writeBody(stored, fields);
  if (body.success) return null;
  const path = String(body.error.issues[0]?.path[0]);
  return path === "accountNumber" ? "number" : (path as AccountField);
}

const E = "budget.sheet.accounts.error";

export const fieldErrorKey = (field: AccountField): string =>
  `${E}.field.${field === "number" ? "accountNumber" : field}`;

const REFUSALS: readonly string[] = [
  "account_code_invalid",
  "account_code_reserved",
  "account_code_taken",
  "account_invalid",
  "account_locked",
  "account_holds_categories",
  "account_in_use",
  "account_not_found",
  "cycle_not_found",
  "unknown_sender",
  "not_found",
];

/** The message of a refused write, by the error code alone; the body is never shown. */
function refusalKey(answer: Answer): string {
  const body = answer.body as { error?: { code?: unknown } } | null;
  const code = String(body?.error?.code ?? "").replace(/^budget\./, "");
  return `${E}.${REFUSALS.includes(code) ? code : "save"}`;
}

/** Null when done. */
function outcome<T extends { ok: boolean }>(schema: Schema<T>, answer: Answer): string | null {
  return parse(schema, answer)?.ok ? null : refusalKey(answer);
}

const settingUrl = (accountId: string) =>
  `/api/ingest/bank-mail-settings/${encodeURIComponent(accountId)}`;

async function saveSetting(
  accountId: string,
  sender: string,
  doFetch: FetchLike,
): Promise<string | null> {
  const body: z.infer<typeof SaveBankMailSettingRequestSchema> = {
    senderAddress: sender.trim(),
    expectMail: true,
  };
  const answer = await request(doFetch, "PUT", settingUrl(accountId), body);
  return outcome(BankMailSettingResponseSchema, answer);
}

export interface SaveOutcome {
  /** Budget holds the account, even when ingest refused its mail settings. */
  stored: boolean;
  accountId?: string;
  errorKey: string | null;
}

/**
 * Creates or updates the account in budget. A new sender is also saved in ingest, as is a new
 * bank or number, which ingest keeps a copy of and has to test again.
 */
export async function saveAccount(
  stored: BankAccountView | undefined,
  fields: AccountFields,
  doFetch: FetchLike = fetch,
): Promise<SaveOutcome> {
  const body = writeBody(stored, fields);
  if (!body.success) {
    return { stored: false, errorKey: fieldErrorKey(accountProblem(stored, fields)!) };
  }
  const answer = await request(
    doFetch,
    stored ? "PUT" : "POST",
    stored ? `/api/budget/accounts/${encodeURIComponent(stored.id)}` : "/api/budget/accounts",
    body.data,
  );
  const parsed = parse(BankAccountResponseSchema, answer);
  if (!parsed?.ok) return { stored: false, errorKey: refusalKey(answer) };
  const { id } = parsed.data.account;
  const mailChanged =
    !stored ||
    !sameSender(stored.mailSender, fields.mailSender) ||
    stored.bankBin !== fields.bankBin ||
    fields.number !== "";
  const errorKey = mailChanged ? await saveSetting(id, fields.mailSender, doFetch) : null;
  return { stored: true, accountId: id, errorKey };
}

export async function deleteAccount(
  accountId: string,
  doFetch: FetchLike = fetch,
): Promise<string | null> {
  const url = `/api/budget/accounts/${encodeURIComponent(accountId)}`;
  return outcome(DeleteBankAccountResponseSchema, await request(doFetch, "DELETE", url));
}

/** Starts the test read, saving the mail setting first when ingest has none for this sender. */
export async function testAccount(
  accountId: string,
  sender: string,
  setting: BankMailSetting | undefined,
  doFetch: FetchLike = fetch,
): Promise<string | null> {
  if (!setting || !sameSender(setting.senderAddress, sender)) {
    const failed = await saveSetting(accountId, sender, doFetch);
    if (failed) return failed;
  }
  const answer = await request(doFetch, "POST", `${settingUrl(accountId)}/test`);
  return outcome(BankMailSettingResponseSchema, answer);
}

/** Whether a test is under way, or read by ingest and not yet confirmed by budget. */
export const awaitsMail = (
  settings: readonly BankMailSetting[],
  accounts: readonly BankAccountView[],
): boolean =>
  settings.some(
    (s) =>
      s.testState === "waiting" ||
      (s.testState === "read" &&
        accounts.some((a) => a.id === s.bankAccountId && !a.emailNotificationsConfirmed)),
  );

type CycleOfRows = Pick<SheetData["cycle"], "state" | "signedAt">;

const pendingTransfer = (rows: readonly FundingAccount[]) =>
  rows.some((r) => r.requiredVnd > 0 && !r.funded);

/** Whether a receipt can still fund a row: budget books them early for a signed next cycle. */
export const awaitsFunding = (cycle: CycleOfRows, rows: readonly FundingAccount[]): boolean =>
  (cycle.state === "awaiting_funds" || (cycle.state === "draft" && !!cycle.signedAt)) &&
  pendingTransfer(rows);

/**
 * Whether the sheet has to be read again: every row of a cycle waiting for money is funded, so
 * the cycle is about to open, which can move its first day.
 */
export const rereadsSheet = (cycle: CycleOfRows, rows: readonly FundingAccount[]): boolean =>
  cycle.state === "awaiting_funds" && rows.length > 0 && !pendingTransfer(rows);

type Typed = Partial<AccountFields> | undefined;
const orNone = (typed: Partial<AccountFields>): Typed =>
  Object.keys(typed).length > 0 ? typed : undefined;

/**
 * The typed values of a card after one more field. A value equal to the stored one is no edit,
 * unless a write is under way: budget is then about to hold `sent`, not `stored`.
 */
export function editAccount(
  typed: Typed,
  stored: AccountFields,
  sent: AccountFields | undefined,
  field: AccountField,
  value: string,
): Typed {
  const next: Partial<AccountFields> = { ...typed, [field]: value };
  if (!sent && value === stored[field]) delete next[field];
  return orNone(next);
}

/** What was typed and is not in what budget has just stored. */
export const unsaved = (typed: Typed, sent: AccountFields): Typed =>
  orNone(
    Object.fromEntries(
      Object.entries(typed ?? {}).filter(([f, v]) => v !== sent[f as AccountField]),
    ) as Partial<AccountFields>,
  );

/** Only the newest read is applied, and an older one resolves when that has happened. */
export function createLatestReader<A, T>(
  load: (arg: A) => Promise<T>,
  apply: (arg: A, value: T) => void,
) {
  let seq = 0;
  let pending = 0;
  let newest: Promise<void> = Promise.resolve();
  return {
    busy: () => pending > 0,
    read(arg: A): Promise<void> {
      const mine = ++seq;
      pending++;
      const done: Promise<void> = load(arg)
        .finally(() => pending--)
        .then((value) => (mine === seq ? apply(arg, value) : newest));
      newest = done;
      return done;
    },
  };
}

export interface Loaded {
  cycle: CycleKey;
  data: AccountData | null;
}

/** A failed poll keeps what is on screen; a failed first read or read after a write does not. */
export const nextLoaded = (
  prev: Loaded | null,
  cycle: CycleKey,
  data: AccountData | null,
  poll: boolean,
): Loaded => (!data && poll && prev?.cycle === cycle && prev.data ? prev : { cycle, data });
