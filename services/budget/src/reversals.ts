/**
 * Money returned for a purchase that is not booked yet (spec 10 sections 5 and 7): it is kept as
 * a refund naming the bank reference of the purchase, and linked to it once that is booked, so the
 * category is restored. Integer VND only.
 */
import type { AnomalyRecord } from "./unknown-spend";
import type { SampleBudgetRecord } from "./onboarding";
import { findRefundOriginal, splitRefund, type RefundCandidate } from "./refunds";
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
 * `findRefundOriginal`. A purchase keeps its own cycle: one that can never be booked was counted
 * nowhere, so a return within that cycle is no income, and one in a later cycle is income.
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
        cycleId: a.cycleId,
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

/**
 * Mutates the record, in the step that opens the question of `purchase`: an incoming leg that was
 * held because its purchase was unknown to the ledger then is netted against it, as if it had
 * arrived afterwards (spec 10 sections 5 and 7). The booking is the one `refund-wiring` makes, with
 * deterministic ids and an audit record each; the events are owed until announced.
 */
export function netHeldReversals(
  record: SampleBudgetRecord,
  purchase: AnomalyRecord,
  at: Date,
): void {
  const ref = purchase.receipt.bankTransactionRef;
  const held = record.pendingLegs
    .filter((l) => l.direction === "in" && l.amountVnd > 0)
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
  for (const leg of held) {
    const found = findRefundOriginal(
      { counterparty: leg.counterparty ?? null, occurredAt: leg.occurredAt },
      refundCandidates(record),
    );
    if (found?.original.unbooked?.receipt.bankTransactionRef !== ref) continue;
    const split = splitRefund({
      originalVnd: found.original.amountVnd,
      alreadyRestoredVnd: found.alreadyRestoredVnd,
      refundVnd: leg.amountVnd,
      sameCycle: found.original.cycleId === record.cycle.id,
    });
    const txn: TransactionRecord = {
      id: `reversal-${leg.bankTransactionRef}`,
      cycleId: record.cycle.id,
      receiptId: leg.receiptId,
      bankTransactionRef: leg.bankTransactionRef,
      bankAccountId: leg.bankAccountId,
      direction: "in",
      amountVnd: leg.amountVnd,
      occurredAt: leg.occurredAt,
      memo: leg.memo,
      counterparty: leg.counterparty ?? null,
      transactionType: "refund",
      reconciliationResult: "adjusted",
      categoryId: found.original.categoryId,
      reversalOfRef: ref,
      restoredVnd: split.restoredVnd,
      announced: false,
    };
    record.pendingLegs = record.pendingLegs.filter(
      (l) => l.bankTransactionRef !== leg.bankTransactionRef,
    );
    record.transactions.push(txn);
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "transaction_recorded",
      detail: {
        cycleId: txn.cycleId,
        transactionId: txn.id,
        receiptId: txn.receiptId,
        bankTransactionRef: txn.bankTransactionRef,
        categoryId: txn.categoryId ?? "",
        amountVnd: txn.amountVnd,
        reconciliationResult: txn.reconciliationResult,
        reversalOfRef: ref,
      },
    });
    if (split.incomeVnd > 0) {
      const entry = {
        id: `income-${txn.id}`,
        amountVnd: split.incomeVnd,
        payer: leg.counterparty ?? "",
        receivedAt: leg.occurredAt,
        sourceTransactionId: txn.id,
        allocatedCycleId: null,
        announced: false,
      };
      record.incomePool.push(entry);
      record.audit.push({
        at: at.toISOString(),
        userId: record.userId,
        action: "income_recorded",
        detail: {
          cycleId: txn.cycleId,
          entryId: entry.id,
          transactionId: txn.id,
          amountVnd: entry.amountVnd,
        },
      });
    }
  }
}

/**
 * Mutates the record, when the read behind `purchase` is rejected: it will never be booked, so
 * what its reversals restored has no category to return to. Each unlinked reversal is taken as
 * money in without an original: it restores nothing and the restored part becomes income, with an
 * audit record each.
 */
export function reevaluateReversals(
  record: SampleBudgetRecord,
  purchase: AnomalyRecord,
  at: Date,
): void {
  const ref = purchase.receipt.bankTransactionRef;
  for (const txn of record.transactions) {
    if (txn.reversalOfRef !== ref || txn.refundOfTransactionId) continue;
    const restoredVnd = txn.restoredVnd ?? 0;
    delete txn.reversalOfRef;
    txn.categoryId = null;
    txn.restoredVnd = 0;
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "reversal_reevaluated",
      detail: {
        cycleId: txn.cycleId,
        transactionId: txn.id,
        bankTransactionRef: txn.bankTransactionRef,
        purchaseRef: ref,
        incomeVnd: restoredVnd,
      },
    });
    if (restoredVnd <= 0) continue;
    const entry = {
      id: `income-reevaluated-${txn.id}`,
      amountVnd: restoredVnd,
      payer: txn.counterparty ?? "",
      receivedAt: txn.occurredAt,
      sourceTransactionId: txn.id,
      allocatedCycleId: null,
      announced: false,
    };
    record.incomePool.push(entry);
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "income_recorded",
      detail: {
        cycleId: txn.cycleId,
        entryId: entry.id,
        transactionId: txn.id,
        amountVnd: entry.amountVnd,
      },
    });
  }
}
