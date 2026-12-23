/**
 * The receipt behind an answered balance gap arrives after the answer (MW-673): the ledger would
 * hold the money twice, so the answer is taken back, as far as the receipt explains it, by a
 * reversing entry. Nothing is edited or deleted. Pure; integer VND only.
 */
import { evaluateBalance, type Movement } from "./balance-evaluation";
import { weekIndexIn } from "./cycle-week";
import type { SampleBudgetRecord } from "./onboarding";
import { applyRecomputedWeeks, recomputeClosedWeeks, type RecomputeOptions } from "./over-limit";
import type { TransactionRecord } from "./transactions";

export const GAP_REVERSAL_PREFIX = "balance-gap-reversal:";

export interface GapReversal {
  answer: TransactionRecord;
  amountVnd: number;
}

const reversalsOf = (record: Pick<SampleBudgetRecord, "transactions">, answer: TransactionRecord) =>
  record.transactions.filter(
    (t) =>
      t.refundOfTransactionId === answer.id && t.bankTransactionRef.startsWith(GAP_REVERSAL_PREFIX),
  );

/**
 * Pure: what to take back from the answers of each checked period. The period's gap is computed
 * again from its two balances over the booked money, plus the purchases that were already counted
 * when it was answered and are still not booked. Answers above that gap are reversed, the latest
 * first.
 */
export function planGapReversals(
  record: Pick<SampleBudgetRecord, "transactions" | "fundings">,
): GapReversal[] {
  const reversedOf = (answer: TransactionRecord) =>
    reversalsOf(record, answer).reduce((sum, t) => sum + t.amountVnd, 0);

  const periods = new Map<string, TransactionRecord[]>();
  for (const t of record.transactions) {
    if (!t.balanceGap) continue;
    const key = `${t.bankAccountId} ${t.occurredAt}`;
    periods.set(key, [...(periods.get(key) ?? []), t]);
  }

  return [...periods.values()].flatMap((answers): GapReversal[] => {
    const left = answers.map((answer) => ({ answer, vnd: answer.amountVnd - reversedOf(answer) }));
    const answeredVnd = left.reduce((sum, a) => sum + a.vnd, 0);
    if (answeredVnd <= 0) return [];
    const { bankAccountId, occurredAt, balanceGap } = answers.at(-1)!;
    const own = new Set(answers.flatMap((a) => [a, ...reversalsOf(record, a)]));
    const ledger = record.transactions.filter((t) => !own.has(t));
    const booked = new Set([
      ...ledger.map((t) => t.bankTransactionRef),
      ...record.fundings.map((f) => f.sourceLegRef),
    ]);
    const pending: Movement[] = balanceGap!.pending
      .filter((p) => !booked.has(p.ref))
      .map((p) => ({ ...p, direction: "out" }));
    const { differenceVnd } = evaluateBalance({
      bankAccountId,
      previous: { balanceVnd: balanceGap!.previousVnd, takenAt: balanceGap!.previousAt },
      actual: { balanceVnd: balanceGap!.actualVnd, takenAt: occurredAt },
      transactions: [...ledger, ...pending],
      fundings: record.fundings,
      toleranceVnd: 0,
    });
    let overVnd = answeredVnd - Math.max(0, -differenceVnd);
    return left.reverse().flatMap(({ answer, vnd }) => {
      const amountVnd = Math.min(vnd, overVnd);
      if (amountVnd <= 0) return [];
      overVnd -= amountVnd;
      return [{ answer, amountVnd }];
    });
  });
}

/**
 * Mutates the record: books the planned reversals with an audit record each. A reversal is a
 * refund of the answer, so category, week and money-in totals net it like any other return. With
 * `cycleId` only the answers of that cycle are reversed.
 */
export function appendGapReversals(
  record: SampleBudgetRecord,
  at: Date,
  cycleId?: string,
): GapReversal[] {
  const planned = planGapReversals(record).filter(
    (p) => cycleId === undefined || p.answer.cycleId === cycleId,
  );
  for (const { answer, amountVnd } of planned) {
    const number = reversalsOf(record, answer).length + 1;
    const id = `gap-reversal-${answer.id}-${number}`;
    const txn: TransactionRecord = {
      id,
      cycleId: answer.cycleId,
      receiptId: id,
      bankTransactionRef: `${GAP_REVERSAL_PREFIX}${answer.id}:${number}`,
      bankAccountId: answer.bankAccountId,
      direction: "in",
      amountVnd,
      occurredAt: answer.occurredAt,
      memo: "",
      counterparty: null,
      transactionType: "refund",
      reconciliationResult: "adjusted",
      categoryId: answer.categoryId,
      refundOfTransactionId: answer.id,
      restoredVnd: amountVnd,
      announced: false,
    };
    record.transactions.push(txn);
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "balance_gap_reversed",
      detail: {
        cycleId: txn.cycleId,
        transactionId: txn.id,
        answerTransactionId: answer.id,
        categoryId: txn.categoryId ?? "",
        amountVnd,
      },
    });
  }
  return planned;
}

/**
 * Mutates the record: `appendGapReversals`, then recomputes the closed weeks of the running cycle
 * in which a reversed category was over its limit, as a category correction does (spec 12 section
 * 3). The settled weeks of an ended cycle are not rewritten.
 */
export function reverseGapAnswers(
  record: SampleBudgetRecord,
  options: RecomputeOptions,
  at: Date,
): void {
  for (const { answer } of appendGapReversals(record, at)) {
    const { cycle } = record;
    if (cycle.state !== "running" || answer.cycleId !== cycle.id) continue;
    const week = weekIndexIn(record, new Date(answer.occurredAt), options.timeZone);
    const overLimit = record.overspends.some(
      (o) => o.cycleId === cycle.id && o.weekIndex >= week && o.categoryId === answer.categoryId,
    );
    if (!overLimit) continue;
    const weeks = recomputeClosedWeeks(record, week, options);
    applyRecomputedWeeks(record, weeks, at, {
      transactionId: answer.id,
      fromCategoryId: answer.categoryId!,
      toCategoryId: answer.categoryId!,
    });
  }
}
