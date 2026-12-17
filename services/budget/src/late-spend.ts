/**
 * Spending of a cycle that already left `running`, known only now because its bank mail came late
 * (MW-438, spec 10 section 8). It is booked to its own cycle and counts in its week, in overspend
 * and in the surplus. A closed surplus split is never edited: a correction is appended to it. No
 * money moves. Time is a parameter; integer VND only.
 */
import { SETTINGS, type SettingKey } from "@my-wife/contracts";
import { weekIndexIn, weekNumberIn } from "./cycle-week";
import { timeZoneFrom, type SampleBudgetRecord } from "./onboarding";
import { recomputeClosedWeeks, type RecomputeOptions } from "./over-limit";
import { percentFrom } from "./overspend";
import { roundingFrom } from "./overview";
import {
  effectiveAllocation,
  splitSurplus,
  surplusSettings,
  surplusTotalVnd,
  type CycleCloseRecord,
  type SurplusShares,
} from "./surplus";
import type { TransactionRecord } from "./transactions";

export type LateSpendOptions = RecomputeOptions & {
  timeZone: string;
  /** Used only for a cycle closed before its percentages were kept with it. */
  shares: SurplusShares;
};

export function lateSpendOptions(settings: Partial<Record<SettingKey, unknown>>): LateSpendOptions {
  const mode = settings["penalty.need_overspend_mode"];
  return {
    roundingVnd: roundingFrom(settings),
    needMode:
      mode === "warn_only" || mode === "penalize"
        ? mode
        : SETTINGS["penalty.need_overspend_mode"].default,
    deductionPercent: percentFrom(settings),
    timeZone: timeZoneFrom(settings),
    shares: surplusSettings(settings),
  };
}

/**
 * The record as seen by each cycle that left `running`: the current one while `closing` or
 * `closed`, and the replaced ones. The lists of the record are shared with them, not copied. A
 * closed cycle without its stored split has nothing to correct, so it takes no late booking.
 */
function endedViews(record: SampleBudgetRecord): SampleBudgetRecord[] {
  const current =
    record.cycle.state === "closing" || record.cycle.state === "closed" ? [record] : [];
  const past = (record.pastCycles ?? []).map((p) => ({ ...record, plan: undefined, ...p }));
  return [...current, ...past].filter(
    (view) =>
      view.cycle.state === "closing" || record.cycleCloses.some((c) => c.cycleId === view.cycle.id),
  );
}

export function hasEndedCycle(record: SampleBudgetRecord): boolean {
  return endedViews(record).length > 0;
}

export function isEndedCycle(record: SampleBudgetRecord, cycleId: string): boolean {
  return endedViews(record).some((v) => v.cycle.id === cycleId);
}

/**
 * Pure: the ended cycle a purchase belongs to: made at or after its opening and no later than the
 * last local day of its last week. Undefined for gap spending and spending of the current cycle.
 */
export function endedCycleFor(
  record: SampleBudgetRecord,
  occurredAt: string,
  timeZone: string,
): SampleBudgetRecord | undefined {
  const at = new Date(occurredAt);
  return endedViews(record).find(
    (view) =>
      view.cycle.openedAt !== null &&
      at.getTime() >= Date.parse(view.cycle.openedAt) &&
      weekNumberIn(view, at, timeZone) <= view.cycle.weeks,
  );
}

/** Surplus of the view's cycle from the spending made within it; gap spending does not reduce it. */
function surplusWithin(view: SampleBudgetRecord, timeZone: string): number {
  return surplusTotalVnd({
    ...view,
    transactions: view.transactions.filter(
      (t) =>
        t.cycleId === view.cycle.id &&
        weekNumberIn(view, new Date(t.occurredAt), timeZone) <= view.cycle.weeks,
    ),
  });
}

/** The cycle that followed `cycleId`: a replaced one, the current one or the next draft. */
function followingCycle(record: SampleBudgetRecord, cycleId: string) {
  if (record.cycle.id === cycleId) return record.nextDraft;
  const past = record.pastCycles ?? [];
  const index = past.findIndex((p) => p.cycle.id === cycleId);
  return index < 0 ? undefined : (past[index + 1] ?? record);
}

/**
 * Recomputes the closed weeks of one category after `txn` was added to it. Only weeks whose excess
 * changed are touched; spending was added, so an excess only grows.
 */
function recomputeOverspend(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
) {
  const cycleId = view.cycle.id;
  const categoryId = txn.categoryId;
  const fromWeek = weekIndexIn(view, new Date(txn.occurredAt), options.timeZone);
  const close = record.cycleCloses.find((c) => c.cycleId === cycleId);
  const mine = (x: { cycleId: string; categoryId: string }) =>
    x.cycleId === cycleId && x.categoryId === categoryId;

  for (const week of recomputeClosedWeeks(view, fromWeek, options)) {
    const { weekIndex, outcome } = week;
    const previous = record.overspends.find((o) => mine(o) && o.weekIndex === weekIndex);
    const found = outcome.overspends.find((o) => o.categoryId === categoryId);
    if (!found || found.excessVnd === previous?.excessVnd) continue;
    record.overspends = record.overspends.filter((o) => o !== previous);
    record.overspends.push({ ...found });

    const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
    let before: number;
    let after: number;
    if (weekIndex < view.cycle.weeks) {
      const next = (a: { categoryId: string; weekIndex: number }) =>
        a.categoryId === categoryId && a.weekIndex === weekIndex + 1;
      const added = outcome.adjustments.filter(next);
      before = sum(record.limitAdjustments.filter(next).map((a) => a.deductionVnd));
      after = sum(added.map((a) => a.deductionVnd));
      record.limitAdjustments = record.limitAdjustments.filter((a) => !next(a));
      record.limitAdjustments.push(...added.map((a) => ({ ...a })));
    } else {
      before = sum(
        [...record.penaltyDebts, ...(close?.carriedExcess ?? [])]
          .filter(mine)
          .map((d) => d.amountVnd),
      );
      after = sum(outcome.debts.filter(mine).map((d) => d.amountVnd));
      settleAddedExcess(record, view, close, categoryId!, after - before, at);
    }
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "overspend_recomputed",
      detail: {
        cycleId,
        weekIndex,
        transactionId: txn.id,
        toCategoryId: categoryId!,
        excessBeforeVnd: previous?.excessVnd ?? 0,
        excessAfterVnd: found.excessVnd,
        deductionBeforeVnd: before,
        deductionAfterVnd: after,
      },
    });
  }
}

/**
 * The added deduction of the last week (spec 10 section 8): once the cycle is closed it goes to
 * the first week of the same category of the next cycle if that week is still open, else it is
 * penalty debt. Before the close it is penalty debt, which the close settles.
 */
function settleAddedExcess(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  close: CycleCloseRecord | undefined,
  categoryId: string,
  addedVnd: number,
  at: Date,
) {
  if (addedVnd <= 0) return;
  const cycleId = view.cycle.id;
  const code = view.categories.find((c) => c.id === categoryId)?.shortCode;
  const next = close ? followingCycle(record, cycleId) : undefined;
  const target = next?.categories.find((c) => c.shortCode === code);
  const open =
    next && !record.closedWeeks.some((w) => w.cycleId === next.cycle.id && w.weekIndex === 1);
  const carried = close && target && open;
  if (carried) {
    record.limitAdjustments.push({ categoryId: target.id, weekIndex: 1, deductionVnd: addedVnd });
    (close.carriedExcess ??= []).push({ cycleId, categoryId, amountVnd: addedVnd });
  } else {
    const debt = record.penaltyDebts.find(
      (d) => d.cycleId === cycleId && d.categoryId === categoryId,
    );
    if (debt) debt.amountVnd += addedVnd;
    else record.penaltyDebts.push({ cycleId, categoryId, amountVnd: addedVnd });
  }
  if (!close) return;
  record.audit.push({
    at: at.toISOString(),
    userId: record.userId,
    action: "last_week_excess_settled",
    detail: {
      cycleId,
      deductedVnd: carried ? addedVnd : 0,
      debtVnd: carried ? 0 : addedVnd,
    },
  });
}

/** Appends the lower surplus split of a closed cycle; the split of the close stays as it was. */
function correctSurplus(
  record: SampleBudgetRecord,
  cycleId: string,
  transactionId: string,
  reducedVnd: number,
  options: LateSpendOptions,
  at: Date,
) {
  const close = record.cycleCloses.find((c) => c.cycleId === cycleId);
  if (!close || reducedVnd <= 0) return;
  const current = effectiveAllocation(close);
  const totalVnd = Math.max(0, current.totalVnd - reducedVnd);
  if (totalVnd === current.totalVnd) return;
  const shares = close.shares ?? options.shares;
  const allocation = {
    ...current,
    totalVnd,
    ...splitSurplus(totalVnd, shares.savingsPercent, shares.futurePurchasesPercent),
  };
  (close.corrections ??= []).push({ at: at.toISOString(), transactionId, allocation });
  record.audit.push({
    at: at.toISOString(),
    userId: record.userId,
    action: "surplus_corrected",
    detail: {
      cycleId,
      transactionId,
      totalBeforeVnd: current.totalVnd,
      totalVnd,
      savingsVnd: allocation.savingsVnd,
      futurePurchasesVnd: allocation.futurePurchasesVnd,
      remainderVnd: allocation.remainderVnd,
    },
  });
}

/**
 * Mutates the record in one step: books `txn` to its ended cycle and applies what follows from it.
 * Returns false, changing nothing, when `txn.cycleId` is not the ended cycle of the purchase.
 */
export function applyLateSpend(
  record: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
): boolean {
  const view = endedCycleFor(record, txn.occurredAt, options.timeZone);
  if (!view || view.cycle.id !== txn.cycleId) return false;
  const before = surplusWithin(view, options.timeZone);
  record.transactions.push({ ...txn });
  const item = view.plannedItems.find((i) => i.id === txn.plannedItemId);
  if (item) item.status = txn.reconciliationResult === "matched" ? "matched" : "mismatch";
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
      lateBooking: 1,
    },
  });
  // `view` may be a copy of the record, so both now read the same transaction list.
  const after = surplusWithin(view, options.timeZone);
  recomputeOverspend(record, view, txn, options, at);
  correctSurplus(record, view.cycle.id, txn.id, before - after, options, at);
  return true;
}
