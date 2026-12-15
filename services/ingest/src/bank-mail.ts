import { SETTINGS } from "@my-wife/contracts";

/** Spec 11, section 1: bank-mail settings per bank account and the test-transaction check. */

export type TestState = "never_tested" | "waiting" | "read" | "failed";

/** Hint keys shown with a failed check; the texts live in the locale files. */
export const TEST_FAILED_HINTS = ["check_forwarding_filter", "check_sender"] as const;
export type TestHint = (typeof TEST_FAILED_HINTS)[number];

export type BankMailSetting = {
  userId: string;
  bankAccountId: string;
  bank: string;
  /** A key of the admin-curated sender map; users cannot add senders. */
  senderKey: string;
  /** The account tail printed in the bank's mails (`bank_account_hint`). */
  bankAccountHint: string;
  expectMail: boolean;
  testState: TestState;
  testStartedAt?: string;
  testHint?: TestHint;
};

export type BankMailInput = Omit<BankMailSetting, "testState" | "testStartedAt" | "testHint">;

export interface BankMailStore {
  find(userId: string, bankAccountId: string): Promise<BankMailSetting | null>;
  listByUser(userId: string): Promise<BankMailSetting[]>;
  save(setting: BankMailSetting): Promise<void>;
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
}

/** The sender key is not in the admin-curated sender map. */
export class UnknownSenderError extends Error {}

/** Creates or edits the settings of one account; an edit keeps the test state. */
export async function saveBankMailSetting(
  store: BankMailStore,
  senderMap: readonly { senderKey: string }[],
  input: BankMailInput,
  _now: Date,
): Promise<BankMailSetting> {
  if (!senderMap.some((s) => s.senderKey === input.senderKey)) {
    throw new UnknownSenderError(`sender ${input.senderKey} is not in the admin sender map`);
  }
  const existing = await store.find(input.userId, input.bankAccountId);
  const next: BankMailSetting = existing
    ? { ...existing, ...input }
    : { ...input, testState: "never_tested" };
  await store.save(next);
  return next;
}

/** Starts (or restarts) the check: the state becomes `waiting` from `now`. */
export async function startTest(
  store: BankMailStore,
  userId: string,
  bankAccountId: string,
  now: Date,
): Promise<BankMailSetting> {
  const s = await store.find(userId, bankAccountId);
  if (!s) throw new Error("bank-mail settings not found");
  const { testHint: _hint, ...rest } = s;
  const next: BankMailSetting = {
    ...rest,
    testState: "waiting",
    testStartedAt: now.toISOString(),
  };
  await store.save(next);
  return next;
}

const timeoutMinutes = (override?: number) =>
  override ?? SETTINGS["ingest.test_read_timeout_minutes"].default;

const isExpired = (s: BankMailSetting, now: Date, timeout?: number) =>
  s.testStartedAt !== undefined &&
  now.getTime() - Date.parse(s.testStartedAt) >= timeoutMinutes(timeout) * 60_000;

/** Fails every waiting check of the user that has outlived the timeout. Time is a parameter. */
export async function expireTests(
  store: BankMailStore,
  userId: string,
  now: Date,
  timeoutMinutesOverride?: number,
): Promise<void> {
  for (const s of await store.listByUser(userId)) {
    if (s.testState === "waiting" && isExpired(s, now, timeoutMinutesOverride)) {
      await store.save({ ...s, testState: "failed", testHint: TEST_FAILED_HINTS[0] });
    }
  }
}

/**
 * The waiting check this receipt answers, matched by sender key and account hint. A check that
 * has already timed out is failed instead and matches nothing.
 */
export async function matchWaitingTest(
  store: BankMailStore,
  userId: string,
  senderKey: string,
  bankAccountHint: string,
  now: Date,
  timeoutMinutesOverride?: number,
): Promise<BankMailSetting | null> {
  await expireTests(store, userId, now, timeoutMinutesOverride);
  const all = await store.listByUser(userId);
  return (
    all.find(
      (s) =>
        s.testState === "waiting" &&
        s.senderKey === senderKey &&
        s.bankAccountHint === bankAccountHint &&
        s.testStartedAt !== undefined &&
        Date.parse(s.testStartedAt) <= now.getTime(),
    ) ?? null
  );
}

export async function markRead(store: BankMailStore, s: BankMailSetting): Promise<void> {
  const { testHint: _hint, ...rest } = s;
  await store.save({ ...rest, testState: "read" });
}
