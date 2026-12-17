import type { BankAccount, EventEnvelope } from "@my-wife/contracts";
import type { SampleBudgetStore } from "./onboarding";

export interface AccountState {
  accountId: string;
  code: string;
  kind: BankAccount["kind"];
  /** `unconfirmed` until a test receipt resolved to the account; the cycle guard reads this. */
  state: "confirmed" | "unconfirmed";
}

/** Reads the confirmation state of every account of the user (empty when none exist). */
export async function getAccountStates(
  store: SampleBudgetStore,
  userId: string,
): Promise<AccountState[]> {
  const record = await store.find(userId);
  return (record?.accounts ?? []).map((a) => ({
    accountId: a.id,
    code: a.code,
    kind: a.kind,
    state: a.emailNotificationsConfirmed ? "confirmed" : "unconfirmed",
  }));
}

/**
 * Handles `receipt.parsed`: the first receipt whose `bankAccountHint` resolves to an account
 * confirms that account's email notifications. The hint resolves when it equals the account
 * code, case-insensitively (decisions.md). Repeats and unresolved hints change nothing.
 */
export function createReceiptHandler(deps: { store: SampleBudgetStore; now: () => Date }) {
  return async function onReceiptParsed(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { bankAccountHint, receiptId } = (event as EventEnvelope<"receipt.parsed">).payload;
    const record = await deps.store.find(event.userId);
    const hint = bankAccountHint.trim().toUpperCase();
    const account = record?.accounts.find((a) => a.code.toUpperCase() === hint);
    if (!account) return;
    await deps.store.confirmAccountEmail(event.userId, account.id, deps.now(), receiptId);
  };
}

/**
 * Handles `receipt.test_read`: `ingest` read a receipt of the account under test, so its email
 * notifications are confirmed and the receipt is remembered as a test. The store looks the account up among the event user's own
 * accounts, so repeats and another user's account change nothing. Nothing is booked.
 */
export function createTestReadHandler(deps: { store: SampleBudgetStore; now: () => Date }) {
  return async function onTestRead(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.test_read") return;
    const { bankAccountId, receiptId } = (event as EventEnvelope<"receipt.test_read">).payload;
    await deps.store.recordTestReceipt(event.userId, bankAccountId, receiptId, deps.now());
    await deps.store.confirmAccountEmail(event.userId, bankAccountId, deps.now(), receiptId);
  };
}
