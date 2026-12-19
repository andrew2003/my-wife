import {
  BankAccountListResponseSchema,
  BankMailSettingListResponseSchema,
  DiscordChannelStatusResponseSchema,
  ListKeysResponseSchema,
  TelegramChannelStatusResponseSchema,
  type BankMailSetting,
  type PublicBankAccount,
} from "@my-wife/contracts";
import type { ChecklistChecks } from "./checklist";

/** Transport limit of one internal read, so setup screens never hang on a stuck service. */
const CHECK_TIMEOUT_MS = 3_000;

export type SetupCheckOptions = {
  /** Read per request, so the dev runner can pass URLs of services that start later. */
  notifyUrl: () => string;
  aiUrl: () => string;
  budgetUrl: () => string;
  ingestUrl: () => string;
  fetch?: typeof fetch;
};

/** The kinds of account first-time setup asks for. */
const SETUP_ACCOUNT_KINDS = ["penalty_savings", "spending"] as const;

const normalizeSender = (address: string) => address.trim().toLowerCase();

/**
 * Every field of `10-budget.md`; the number is only seen masked, with its last four digits.
 * `budget` stores any sender, but mail is only read from a sender of the admin map.
 */
function isComplete(account: PublicBankAccount, mappedSenders: string[]): boolean {
  const { name, code, bankBin, holderName, mailSender, mailSubjectKeyword } = account;
  return (
    [name, code, bankBin, holderName, mailSender, mailSubjectKeyword].every((v) => v.trim()) &&
    /\d{4}$/.test(account.accountNumberMasked) &&
    mappedSenders.map(normalizeSender).includes(normalizeSender(mailSender))
  );
}

/**
 * A read test counts only while the account still has the bank, the digits and the sender it was
 * run with: `budget` may have changed them since `ingest` saved its setting.
 */
function isTested(account: PublicBankAccount, settings: BankMailSetting[]): boolean {
  return settings.some(
    (s) =>
      s.bankAccountId === account.id &&
      s.testState === "read" &&
      s.bankBin === account.bankBin &&
      account.accountNumberMasked.endsWith(s.bankAccountHint) &&
      normalizeSender(s.senderAddress) === normalizeSender(account.mailSender),
  );
}

const coversSetupKinds = (accounts: PublicBankAccount[]) =>
  SETUP_ACCOUNT_KINDS.every((kind) => accounts.some((a) => a.kind === kind));

/**
 * The real setup checks identity reads over internal REST (spec 40 section 7). Every check
 * throws when the answer cannot be read, which leaves the item pending.
 */
export function createSetupChecks(opts: SetupCheckOptions): Required<ChecklistChecks> {
  async function read(url: string, userId: string): Promise<unknown> {
    const res = await (opts.fetch ?? fetch)(url, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`setup check answered ${res.status}`);
    return res.json();
  }

  async function linked(channel: "telegram" | "discord", userId: string): Promise<boolean> {
    const schema =
      channel === "telegram"
        ? TelegramChannelStatusResponseSchema
        : DiscordChannelStatusResponseSchema;
    const body = schema.parse(await read(`${opts.notifyUrl()}/channels/${channel}`, userId));
    if (!body.ok) throw new Error("setup check refused");
    return body.data.linked;
  }

  async function completeAccounts(
    userId: string,
    mappedSenders: string[],
  ): Promise<PublicBankAccount[]> {
    const body = BankAccountListResponseSchema.parse(
      await read(`${opts.budgetUrl()}/budget/accounts`, userId),
    );
    if (!body.ok) throw new Error("setup check refused");
    return body.data.accounts.filter((a) => isComplete(a, mappedSenders));
  }

  return {
    async bankAccountsComplete(userId, mappedSenders) {
      return coversSetupKinds(await completeAccounts(userId, mappedSenders));
    },
    async forwardingVerified(userId, mappedSenders) {
      const accounts = await completeAccounts(userId, mappedSenders);
      if (!coversSetupKinds(accounts)) return false;
      const body = BankMailSettingListResponseSchema.parse(
        await read(`${opts.ingestUrl()}/bank-mail-settings`, userId),
      );
      if (!body.ok) throw new Error("setup check refused");
      return coversSetupKinds(accounts.filter((a) => isTested(a, body.data.settings)));
    },
    async channelLinked(userId) {
      const results = await Promise.allSettled([
        linked("telegram", userId),
        linked("discord", userId),
      ]);
      // One linked channel is enough, whatever happens to the other read.
      if (results.some((r) => r.status === "fulfilled" && r.value)) return true;
      const failed = results.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      return false;
    },
    async llmKeyValid(userId) {
      // A user has at most one key per role, so the first page holds the primary one.
      const body = ListKeysResponseSchema.parse(await read(`${opts.aiUrl()}/keys`, userId));
      if (!body.ok) throw new Error("setup check refused");
      return body.data.keys.some((k) => k.role === "primary" && k.valid);
    },
  };
}
