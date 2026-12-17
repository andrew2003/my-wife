/**
 * Money returned for a purchase that is not booked yet (spec 10 sections 5 and 7): it is kept as
 * a refund naming the bank reference of the purchase, and linked to it once that is booked, so the
 * category is restored. Integer VND only.
 */
import type { AnomalyRecord } from "./unknown-spend";
import type { SampleBudgetRecord } from "./onboarding";
import type { RefundCandidate } from "./refunds";
import type { TransactionRecord } from "./transactions";

/** Closed without booking although the money left: its cycle can no longer take it. */
const UNBOOKED_CLOSE_REASONS: readonly (string | undefined)[] = [
  "cycle_not_running",
  "earlier_cycle",
];

/** Pure: whether the money of this anomaly left an account and can be missing from the ledger. */
export function isUnbookedPurchase({ state, closedReason, receipt }: AnomalyRecord): boolean {
  if (state !== "open" && !UNBOOKED_CLOSE_REASONS.includes(closedReason)) return false;
  return receipt.direction === "out" && receipt.amountVnd > 0;
}

/** A purchase waiting for its booking, seen as the original a refund can return. */
export type ReversalCandidate = RefundCandidate & { unbooked?: AnomalyRecord };

const unbookedId = (ref: string) => `unbooked:${ref}`;

/**
 * Pure: the booked transactions and the purchases still unbooked, one for each bank reference, for
 * `findRefundOriginal`. A purchase that can never be booked was counted in no cycle, so it
 * belongs to the current one: its return restores nothing and is no income either.
 */
export function refundCandidates(
  record: Pick<SampleBudgetRecord, "cycle" | "transactions" | "fundings" | "anomalies">,
): ReversalCandidate[] {
  const seen = new Set([
    ...record.transactions.map((t) => t.bankTransactionRef),
    ...record.fundings.map((f) => f.sourceLegRef),
  ]);
  const unbooked = record.anomalies.flatMap((a): ReversalCandidate[] => {
    const ref = a.receipt.bankTransactionRef;
    if (!isUnbookedPurchase(a) || seen.has(ref)) return [];
    seen.add(ref);
    return [
      {
        id: unbookedId(ref),
        cycleId: a.state === "open" ? a.cycleId : record.cycle.id,
        categoryId: null,
        direction: "out",
        amountVnd: a.receipt.amountVnd,
        occurredAt: a.receipt.occurredAt,
        counterparty: a.receipt.counterparty,
        transactionType: "unknown",
        unbooked: a,
      },
    ];
  });
  const booked = record.transactions.map((t) =>
    t.reversalOfRef && !t.refundOfTransactionId
      ? { ...t, refundOfTransactionId: unbookedId(t.reversalOfRef) }
      : t,
  );
  return [...booked, ...unbooked];
}

/** Pure: what was already returned of a purchase of `cycleId` that is not booked yet. */
export function reversedVnd(
  record: Pick<SampleBudgetRecord, "transactions">,
  cycleId: string,
  purchaseRef: string,
): number {
  return record.transactions
    .filter((t) => t.reversalOfRef === purchaseRef && t.cycleId === cycleId)
    .reduce((sum, t) => sum + (t.restoredVnd ?? 0), 0);
}

/**
 * Mutates the record, in the step that books `purchase`: its reversals of the same cycle take its
 * category and point at it, with an audit record each.
 */
export function linkReversals(
  record: Pick<SampleBudgetRecord, "userId" | "transactions" | "audit">,
  purchase: TransactionRecord,
  at: Date,
): void {
  if (purchase.direction !== "out") return;
  for (const reversal of record.transactions) {
    if (
      reversal.reversalOfRef !== purchase.bankTransactionRef ||
      reversal.cycleId !== purchase.cycleId ||
      reversal.refundOfTransactionId
    ) {
      continue;
    }
    reversal.refundOfTransactionId = purchase.id;
    reversal.categoryId = purchase.categoryId;
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "reversal_linked",
      detail: {
        cycleId: purchase.cycleId,
        transactionId: reversal.id,
        purchaseTransactionId: purchase.id,
        categoryId: purchase.categoryId ?? "",
        restoredVnd: reversal.restoredVnd ?? 0,
      },
    });
  }
}
