import {
  BANK_MAIL_TEST_MEMO_MAX,
  SETTINGS,
  type BankMailSetting as BankMailSettingView,
  type BankMailTestHint,
  type BankMailTestState,
} from "@my-wife/contracts";
import type { BankAccountSummary } from "./budget-client";

/** Spec 11, section 1: bank-mail settings per bank account and the test-transaction check. */

export type TestState = BankMailTestState;

/** Hint keys shown with a failed check; the texts live in the locale files. */
export const TEST_FAILED_HINTS = ["check_forwarding_filter", "check_sender"] as const;
export type TestHint = BankMailTestHint;

/** The stored setting; the signature result is not stored, it follows from the state `read`. */
export type BankMailSetting = Omit<BankMailSettingView, "dkimVerified"> & { userId: string };

export type BankMailInput = {
  userId: string;
  /** The user's own account, as `budget` lists it. */
  account: BankAccountSummary;
  senderAddress: string;
  expectMail: boolean;
};

export interface BankMailStore {
  find(userId: string, bankAccountId: string): Promise<BankMailSetting | null>;
  listByUser(userId: string): Promise<BankMailSetting[]>;
  save(setting: BankMailSetting): Promise<void>;
  /**
   * Atomically marks the check that started at `setting.testStartedAt` as read; false when it
   * was already read or restarted, so one check is answered once.
   */
  claimRead(setting: BankMailSetting, readAt: Date, memo?: string): Promise<boolean>;
  /**
   * Atomically fails the check that started at `setting.testStartedAt`, unless it was read or
   * restarted since `setting` was loaded.
   */
  expireCheck(setting: BankMailSetting, hint: TestHint): Promise<void>;
  /**
   * Atomically undoes a claim: puts back the test state `before` had, unless the check was
   * restarted or reset since. Other settings are left as they are now.
   */
  releaseRead(before: BankMailSetting): Promise<void>;
}

export class MemoryBankMailStore implements BankMailStore {
  private readonly rows = new Map<string, BankMailSetting>();
  private key = (u: string, a: string) => `${u}\u0000${a}`;

  async find(userId: string, bankAccountId: string) {
    const r = this.rows.get(this.key(userId, bankAccountId));
    return r ? { ...r } : null;
  }

  async listByUser(userId: string) {
    return [...this.rows.values()].filter((r) => r.userId === userId).map((r) => ({ ...r }));
  }

  async save(setting: BankMailSetting) {
    this.rows.set(this.key(setting.userId, setting.bankAccountId), { ...setting });
  }

  async claimRead(setting: BankMailSetting, readAt: Date, memo?: string) {
    const key = this.key(setting.userId, setting.bankAccountId);
    const row = this.rows.get(key);
    if (!row || row.testState === "read" || row.testStartedAt !== setting.testStartedAt)
      return false;
    const { testHint: _hint, ...rest } = row;
    this.rows.set(key, {
      ...rest,
      testState: "read",
      testReadAt: readAt.toISOString(),
      ...(memo ? { testReadMemo: memo } : {}),
    });
    return true;
  }

  async expireCheck(setting: BankMailSetting, hint: TestHint) {
    const key = this.key(setting.userId, setting.bankAccountId);
    const row = this.rows.get(key);
    if (row?.testState !== "waiting" || row.testStartedAt !== setting.testStartedAt) return;
    this.rows.set(key, { ...row, testState: "failed", testHint: hint });
  }

  async releaseRead(before: BankMailSetting) {
    const key = this.key(before.userId, before.bankAccountId);
    const row = this.rows.get(key);
    if (row?.testState !== "read" || row.testStartedAt !== before.testStartedAt) return;
    const { testReadAt: _readAt, testReadMemo: _memo, testHint: _hint, ...rest } = row;
    this.rows.set(key, {
      ...rest,
      testState: before.testState,
      ...(before.testHint ? { testHint: before.testHint } : {}),
    });
  }
}

/** The sender address is not in the admin-curated sender map. */
export class UnknownSenderError extends Error {}

/** Only the four digits the masked view shows; a number without them cannot be checked. */
function hintOf(account: BankAccountSummary): string {
  const hint = /\d{4}$/.exec(account.accountNumberMasked)?.[0];
  if (!hint) throw new Error("bank account number has no four-digit tail");
  return hint;
}

/**
 * Creates or edits the settings of one account. A passed or waiting check stays only while
 * the bank, the sender and the account digits it depends on are unchanged.
 */
export async function saveBankMailSetting(
  store: BankMailStore,
  senderMap: readonly { senderKey: string; senderAddress: string }[],
  input: BankMailInput,
): Promise<BankMailSetting> {
  const wanted = input.senderAddress.toLowerCase();
  const entry = senderMap.find((s) => s.senderAddress.toLowerCase() === wanted);
  if (!entry) throw new UnknownSenderError("sender is not in the admin sender map");
  const data = {
    userId: input.userId,
    bankAccountId: input.account.id,
    bankBin: input.account.bankBin,
    senderKey: entry.senderKey,
    senderAddress: entry.senderAddress,
    bankAccountHint: hintOf(input.account),
    expectMail: input.expectMail,
  };
  const existing = await store.find(input.userId, input.account.id);
  const unchanged =
    existing !== null &&
    existing.senderKey === data.senderKey &&
    existing.bankBin === data.bankBin &&
    existing.bankAccountHint === data.bankAccountHint;
  const next: BankMailSetting = unchanged
    ? { ...existing, ...data }
    : { ...data, testState: "never_tested" };
  await store.save(next);
  return next;
}

/** Starts (or restarts) the check from `now`; null when the account has no saved settings. */
export async function startTest(
  store: BankMailStore,
  userId: string,
  account: BankAccountSummary,
  now: Date,
): Promise<BankMailSetting | null> {
  const s = await store.find(userId, account.id);
  if (!s) return null;
  const { testHint: _hint, testReadAt: _readAt, testReadMemo: _memo, ...rest } = s;
  const next: BankMailSetting = {
    ...rest,
    // The number may have been edited since the settings were saved.
    bankBin: account.bankBin,
    bankAccountHint: hintOf(account),
    testState: "waiting",
    testStartedAt: now.toISOString(),
  };
  await store.save(next);
  return next;
}

const timeoutMs = (minutes?: number) =>
  (minutes ?? SETTINGS["ingest.test_read_timeout_minutes"].default) * 60_000;

const expiresAt = (s: BankMailSetting, minutes?: number) =>
  Date.parse(s.testStartedAt ?? "") + timeoutMs(minutes);

/** Checks of this sender that were already running when the mail arrived, expired or not. */
async function runningChecks(store: BankMailStore, mail: ArrivedMail) {
  const at = mail.receivedAt.getTime();
  return (await store.listByUser(mail.userId)).filter(
    (s) =>
      (s.testState === "waiting" || s.testState === "failed") &&
      s.senderKey === mail.senderKey &&
      s.testStartedAt !== undefined &&
      Date.parse(s.testStartedAt) <= at,
  );
}

type ArrivedMail = Pick<TestReceipt, "userId" | "senderKey" | "receivedAt">;

/**
 * Whether a mail whose facts are not read yet could still answer a check: the account digits
 * are unknown, so any unexpired check of its sender counts. Changes nothing.
 */
export async function mayAnswerTest(
  store: BankMailStore,
  mail: ArrivedMail,
  readTimeout: () => Promise<number | undefined>,
): Promise<boolean> {
  const checks = await runningChecks(store, mail);
  if (checks.length === 0) return false;
  const minutes = await readTimeout();
  return checks.some((s) => mail.receivedAt.getTime() < expiresAt(s, minutes));
}

/** Fails every waiting check of the user that has outlived the timeout. Time is a parameter. */
export async function expireTests(
  store: BankMailStore,
  userId: string,
  now: Date,
  timeoutMinutes?: number,
): Promise<void> {
  for (const s of await store.listByUser(userId)) {
    if (s.testState === "waiting" && now.getTime() >= expiresAt(s, timeoutMinutes)) {
      await store.expireCheck(s, TEST_FAILED_HINTS[0]);
    }
  }
}

/** The digits a mail prints may be fewer or more than the four that are stored. */
const MIN_TAIL_DIGITS = 3;
const sameAccount = (hint: string, tail: string) =>
  tail.length >= MIN_TAIL_DIGITS && (tail.endsWith(hint) || hint.endsWith(tail));

/**
 * What is kept of the memo of a test mail (ADR 0088): one line without control or format
 * characters, bounded. It stays untrusted text.
 */
function keptMemo(memo: string): string {
  return memo
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, BANK_MAIL_TEST_MEMO_MAX)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
}

/** A receipt that passed authentication and verification. */
export type TestReceipt = {
  userId: string;
  senderKey: string;
  /** The account digits printed in the mail. */
  accountTail: string;
  /** The memo printed in the mail, untrusted; empty when the mail has none. */
  memo: string;
  /** When the mail arrived: a slow read of it does not count against the timeout. */
  receivedAt: Date;
  /** When `ingest` read it, which for a model read is later than the arrival. */
  readAt: Date;
};

/**
 * Answers the check this receipt belongs to, if any: it is claimed, then announced. When the
 * announcement fails the check is put back, so a redelivery can answer it.
 */
export async function answerWaitingTest(
  store: BankMailStore,
  receipt: TestReceipt,
  readTimeout: () => Promise<number | undefined>,
  announce: (setting: BankMailSetting) => Promise<void>,
): Promise<boolean> {
  const at = receipt.receivedAt.getTime();
  const candidates = (await runningChecks(store, receipt)).filter((s) =>
    sameAccount(s.bankAccountHint, receipt.accountTail),
  );
  if (candidates.length === 0) return false;
  const minutes = await readTimeout();
  await expireTests(store, receipt.userId, receipt.receivedAt, minutes);
  // Two accounts can share their last digits: the check started last is the one in progress.
  const match = candidates
    .filter((s) => at < expiresAt(s, minutes))
    .sort((a, b) => Date.parse(b.testStartedAt!) - Date.parse(a.testStartedAt!))[0];
  if (!match || !(await store.claimRead(match, receipt.readAt, keptMemo(receipt.memo))))
    return false;
  try {
    await announce(match);
  } catch (err) {
    await store.releaseRead(match);
    throw err;
  }
  return true;
}
