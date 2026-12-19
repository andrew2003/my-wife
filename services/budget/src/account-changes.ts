/**
 * Adding, editing and deleting bank accounts (spec 10-budget.md sections 1 and 2, MW-379). Pure
 * over one budget record: no I/O and no clock. The functions mutate the record they are given and
 * write the audit records; the store calls them without an await in between, so checks and writes
 * are one step. The full account number never enters an audit record or a result.
 */
import {
  ACCOUNT_CODE_PATTERN,
  BANKS,
  UNASSIGNED_ACCOUNT_ID,
  type BankAccount,
  type UpdateBankAccountRequest,
} from "@my-wife/contracts";
import { maskAccountNumber } from "./bank-accounts";
import type { AuditRecord, SampleBudgetRecord } from "./onboarding";
import { RESERVED_SHORT_CODES } from "./transfer-codes";
import { isFrozenDraft } from "./signed-draft";

export type AccountChangeError =
  | "cycle_not_found"
  | "account_not_found"
  | "account_invalid"
  | "account_code_invalid"
  | "account_code_reserved"
  | "account_code_taken"
  | "account_locked"
  | "account_holds_categories"
  | "account_in_use";

export type AccountChangeResult =
  { ok: true; account: BankAccount } | { ok: false; error: AccountChangeError; field?: string };

/** The fields of an account without its id; `accountNumber` is required when adding. */
export type AccountInput = UpdateBankAccountRequest;

const fail = (error: AccountChangeError, field?: string): AccountChangeResult => ({
  ok: false,
  error,
  ...(field ? { field } : {}),
});

type DraftCategory = SampleBudgetRecord["categories"][number];

/**
 * Pure: puts every category the draft placed by kind into the first account of that kind. Savings
 * categories are held by the spending account while there is no savings account. Categories with
 * no `draftAccountKind` were not placed this way and are left alone.
 */
export function placeDraftCategories(
  categories: readonly DraftCategory[],
  accounts: readonly BankAccount[],
): DraftCategory[] {
  const first = (kind: BankAccount["kind"]) => accounts.find((a) => a.kind === kind);
  return categories.map((c) => {
    const kind = c.draftAccountKind;
    if (!kind) return c;
    const account = first(kind) ?? (kind === "savings" ? first("spending") : undefined);
    const bankAccountId = account?.id ?? UNASSIGNED_ACCOUNT_ID;
    return bankAccountId === c.bankAccountId ? c : { ...c, bankAccountId };
  });
}

/** Re-places the draft categories after the accounts changed, with one audit record per move. */
function replaceCategories(record: SampleBudgetRecord, at: Date): void {
  const place = (categories: DraftCategory[]): DraftCategory[] => {
    const next = placeDraftCategories(categories, record.accounts);
    next.forEach((c, i) => {
      const from = categories[i]!.bankAccountId;
      if (c.bankAccountId === from) return;
      record.audit.push(
        entry(record, at, "category_account_changed", {
          categoryId: c.id,
          from,
          to: c.bankAccountId,
        }),
      );
    });
    return next;
  };
  // The categories of an approved or signed cycle are fixed; only open drafts move.
  if (record.cycle.state === "draft" && !isFrozenDraft(record, record.cycle, at)) {
    record.categories = place(record.categories);
  }
  const next = record.nextDraft;
  if (next && !isFrozenDraft(record, next.cycle, at)) next.categories = place(next.categories);
}

const entry = (
  record: SampleBudgetRecord,
  at: Date,
  action: AuditRecord["action"],
  detail: AuditRecord["detail"],
): AuditRecord => ({ at: at.toISOString(), userId: record.userId, action, detail });

const allCategories = (record: SampleBudgetRecord) => [
  ...record.categories,
  ...(record.nextDraft?.categories ?? []),
];

/** Whether a category of the current cycle holds the account; the next draft does not count. */
const currentHolds = (record: SampleBudgetRecord, accountId: string): boolean =>
  record.categories.some((c) => c.bankAccountId === accountId);

/** Whether a signed draft holds the account, so its funding code and placement are fixed. */
function signedHolds(record: SampleBudgetRecord, accountId: string, at: Date): boolean {
  const { cycle, categories, nextDraft } = record;
  return [{ cycle, categories }, ...(nextDraft ? [nextDraft] : [])].some(
    (draft) =>
      isFrozenDraft(record, draft.cycle, at) &&
      draft.categories.some((c) => c.bankAccountId === accountId),
  );
}

/** A BIN is known when it is in the bank list of ADR 0075. */
const isKnownBin = (bin: string): boolean => BANKS.some((b) => b.bin === bin);

/** Why `code` cannot be the code of the account `accountId`, or undefined when it can. */
function codeProblem(
  record: SampleBudgetRecord,
  code: string,
  accountId: string | undefined,
): AccountChangeError | undefined {
  if (RESERVED_SHORT_CODES.includes(code)) return "account_code_reserved";
  if (!ACCOUNT_CODE_PATTERN.test(code)) return "account_code_invalid";
  const taken =
    record.accounts.some((a) => a.id !== accountId && a.code.toUpperCase() === code) ||
    allCategories(record).some((c) => c.shortCode.toUpperCase() === code);
  return taken ? "account_code_taken" : undefined;
}

export function addAccount(
  record: SampleBudgetRecord,
  input: AccountInput & { id: string },
  at: Date,
): AccountChangeResult {
  const { accountNumber } = input;
  if (accountNumber === undefined) return fail("account_invalid", "accountNumber");
  if (!isKnownBin(input.bankBin)) return fail("account_invalid", "bankBin");
  const code = input.code.toUpperCase();
  const problem = codeProblem(record, code, undefined);
  if (problem) return fail(problem, "code");
  const account: BankAccount = {
    id: input.id,
    name: input.name,
    code,
    kind: input.kind,
    bankBin: input.bankBin,
    accountNumber,
    holderName: input.holderName,
    mailSender: input.mailSender,
    mailSubjectKeyword: input.mailSubjectKeyword,
    emailNotificationsConfirmed: false,
  };
  record.accounts.push(account);
  record.audit.push(
    entry(record, at, "account_added", {
      accountId: account.id,
      kind: account.kind,
      code,
      bankBin: account.bankBin,
      accountNumberMasked: maskAccountNumber(accountNumber),
    }),
  );
  replaceCategories(record, at);
  return { ok: true, account };
}

/** The fields a change of which is written to the audit record. */
const FIELDS = [
  "kind",
  "name",
  "code",
  "bankBin",
  "accountNumber",
  "holderName",
  "mailSender",
  "mailSubjectKeyword",
] as const;

export function updateAccount(
  record: SampleBudgetRecord,
  accountId: string,
  input: AccountInput,
  at: Date,
): AccountChangeResult {
  const account = record.accounts.find((a) => a.id === accountId);
  if (!account) return fail("account_not_found");
  const next: BankAccount = {
    ...account,
    ...input,
    code: input.code.toUpperCase(),
    accountNumber: input.accountNumber ?? account.accountNumber,
  };
  // An unchanged BIN is kept as it is, so a sample account stays editable.
  if (next.bankBin !== account.bankBin && !isKnownBin(next.bankBin)) {
    return fail("account_invalid", "bankBin");
  }
  // An unchanged code is kept as it is, whatever rule it was created under.
  if (next.code !== account.code.toUpperCase()) {
    const problem = codeProblem(record, next.code, accountId);
    if (problem) return fail(problem, "code");
  }
  const changed = FIELDS.filter((f) => next[f] !== account[f]);
  if (changed.length === 0) return { ok: true, account };
  if (signedHolds(record, accountId, at)) {
    const fixed = changed.find((f) => f === "code" || f === "kind");
    if (fixed) return fail("account_locked", fixed);
  }
  if (currentHolds(record, accountId)) {
    const { state } = record.cycle;
    if (changed.includes("kind") && state !== "draft") return fail("account_locked", "kind");
    // The funding memo the user was told to type holds the code.
    if (changed.includes("code") && state === "awaiting_funds") {
      return fail("account_locked", "code");
    }
  }
  // Mail from another bank, account or sender has to be proven by a new test receipt.
  const reset = changed.some((f) => f === "bankBin" || f === "accountNumber" || f === "mailSender");
  const detail: AuditRecord["detail"] = { accountId, changed: changed.join(",") };
  if (changed.includes("code")) Object.assign(detail, { fromCode: account.code, code: next.code });
  if (changed.includes("kind")) Object.assign(detail, { fromKind: account.kind, kind: next.kind });
  if (changed.includes("accountNumber")) {
    detail.accountNumberMasked = maskAccountNumber(next.accountNumber);
  }
  if (reset && account.emailNotificationsConfirmed) detail.emailConfirmationReset = 1;
  Object.assign(account, next, reset ? { emailNotificationsConfirmed: false } : {});
  record.audit.push(entry(record, at, "account_updated", detail));
  replaceCategories(record, at);
  return { ok: true, account };
}

export function deleteAccount(
  record: SampleBudgetRecord,
  accountId: string,
  at: Date,
): AccountChangeResult {
  const account = record.accounts.find((a) => a.id === accountId);
  if (!account) return fail("account_not_found");
  // Categories of the next draft are not approved yet: they fall back to another account below.
  if (currentHolds(record, accountId) || signedHolds(record, accountId, at)) {
    return fail("account_holds_categories");
  }
  const inUse = [...record.transactions, ...record.fundings, ...record.pendingLegs].some(
    (r) => r.bankAccountId === accountId,
  );
  if (inUse || record.fundings.some((f) => f.sourceLeg?.bankAccountId === accountId)) {
    return fail("account_in_use");
  }
  record.accounts = record.accounts.filter((a) => a.id !== accountId);
  const fallback = record.accounts.find((a) => a.kind === "spending") ?? record.accounts[0];
  for (const c of record.nextDraft?.categories ?? []) {
    if (c.bankAccountId !== accountId) continue;
    c.bankAccountId = fallback?.id ?? UNASSIGNED_ACCOUNT_ID;
    record.audit.push(
      entry(record, at, "category_account_changed", {
        categoryId: c.id,
        from: accountId,
        to: c.bankAccountId,
      }),
    );
  }
  record.audit.push(
    entry(record, at, "account_deleted", {
      accountId,
      kind: account.kind,
      code: account.code,
      accountNumberMasked: maskAccountNumber(account.accountNumber),
    }),
  );
  return { ok: true, account };
}
