/**
 * What ingest reads from budget: the user's own bank accounts, with the number masked. A read
 * that fails throws, so an account is never guessed to be missing or present.
 */
import { BankAccountListResponseSchema, type PublicBankAccount } from "@my-wife/contracts";

export class BudgetUnavailableError extends Error {
  override name = "BudgetUnavailableError";
}

export type BankAccountSummary = Pick<PublicBankAccount, "id" | "bankBin" | "accountNumberMasked">;

export interface BankAccountSource {
  /** The accounts of this user only. */
  list(userId: string): Promise<BankAccountSummary[]>;
}

export type BudgetFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** Transport limit of one read, not a user rule. */
const READ_TIMEOUT_MS = 3_000;

export function createBudgetClient(deps: {
  budgetUrl: string | (() => string);
  fetch?: BudgetFetch;
}): BankAccountSource {
  const doFetch: BudgetFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  return {
    async list(userId) {
      const base = typeof deps.budgetUrl === "function" ? deps.budgetUrl() : deps.budgetUrl;
      try {
        const res = await doFetch(`${base}/budget/accounts`, {
          headers: { "x-user-id": userId },
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
        if (res.ok) {
          const body = BankAccountListResponseSchema.safeParse(await res.json());
          if (body.success && body.data.ok) return body.data.data.accounts;
        }
      } catch {
        // reported below, without any response content
      }
      throw new BudgetUnavailableError("budget read failed: /budget/accounts");
    },
  };
}
