/**
 * The balance equation of the weekly check (spec 10 section 9), shared by the check and by the
 * reversal of answered gaps. Pure; integer VND only.
 */
import { isDebtWriteOffRef } from "./debts";
import type { FundingRecord } from "./onboarding";
import type { TransactionRecord } from "./transactions";

/** A balance of one account at one moment (contracts: BalanceSnapshotSchema). */
export interface BalanceSnapshot {
  bankAccountId: string;
  balanceVnd: number;
  source: "user" | "email";
  takenAt: string;
}

export interface BalanceEvaluation {
  expectedVnd: number;
  /** actual minus expected: negative means money left that the ledger does not explain. */
  differenceVnd: number;
  exceeds: boolean;
}

export interface EvaluateBalanceInput {
  bankAccountId: string;
  previous: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">;
  actual: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">;
  transactions: readonly (Pick<
    TransactionRecord,
    "direction" | "amountVnd" | "occurredAt" | "bankAccountId"
  > & { bankTransactionRef?: string })[];
  /** Funding receipts are not booked as transactions, so they are passed separately. */
  fundings?: readonly Pick<
    FundingRecord,
    | "bankAccountId"
    | "bankTransactionRef"
    | "amountVnd"
    | "occurredAt"
    | "sourceLegRef"
    | "sourceLeg"
  >[];
  toleranceVnd: number;
}

export type Movement = EvaluateBalanceInput["transactions"][number];

/**
 * The money funding receipts moved: into the funded account and, once the sending leg is known,
 * out of its source account. A side already booked as a transaction is left out.
 */
function fundingMovements(input: EvaluateBalanceInput): Movement[] {
  const sides = (input.fundings ?? []).flatMap((f): Movement[] => {
    const incoming: Movement = { ...f, direction: "in" };
    if (!f.sourceLeg || !f.sourceLegRef) return [incoming];
    const outgoing: Movement = {
      ...f.sourceLeg,
      bankTransactionRef: f.sourceLegRef,
      amountVnd: f.amountVnd,
      direction: "out",
    };
    return [incoming, outgoing];
  });
  return sides.filter(
    (m) =>
      !input.transactions.some(
        (t) =>
          t.bankTransactionRef === m.bankTransactionRef &&
          t.bankAccountId === m.bankAccountId &&
          t.direction === m.direction,
      ),
  );
}

/** Whether a movement of this account falls after the previous snapshot, up to the new one. */
export function isBetween(
  m: Pick<Movement, "bankAccountId" | "occurredAt">,
  bankAccountId: string,
  previousAt: string,
  actualAt: string,
): boolean {
  const at = Date.parse(m.occurredAt);
  return (
    m.bankAccountId === bankAccountId && at > Date.parse(previousAt) && at <= Date.parse(actualAt)
  );
}

/**
 * Pure: `expected = previous snapshot + inflows - outflows` of the account for transactions
 * and funding receipts after the previous snapshot up to and including the new one (spec 10
 * section 9). The gap exceeds the tolerance only when strictly larger.
 */
export function evaluateBalance(input: EvaluateBalanceInput): BalanceEvaluation {
  let expectedVnd = input.previous.balanceVnd;
  for (const t of [...input.transactions, ...fundingMovements(input)]) {
    if (!isBetween(t, input.bankAccountId, input.previous.takenAt, input.actual.takenAt)) continue;
    // A debt write-off is booked as an expense but no money left the account.
    if (isDebtWriteOffRef(t.bankTransactionRef)) continue;
    expectedVnd += t.direction === "in" ? t.amountVnd : -t.amountVnd;
  }
  const differenceVnd = input.actual.balanceVnd - expectedVnd;
  return { expectedVnd, differenceVnd, exceeds: Math.abs(differenceVnd) > input.toleranceVnd };
}
