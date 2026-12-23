/**
 * Spending of a cycle that already left `running`, known only now because its bank mail came late
 * (MW-438, spec 10 section 8). It is booked to its own cycle and counts in its week, in overspend
 * and in the surplus. A closed surplus split is never edited: a correction is appended to it. No
 * money moves. Time is a parameter; integer VND only.
 */
import { type BudgetCategory, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { weekIndexIn, weekNumberIn } from "./cycle-week";
import { contingencyBalanceOf, exceptionQuotaFrom, type ExceptionClaim } from "./exceptions";
import { timeZoneFrom, type SampleBudgetRecord, type SampleBudgetStore } from "./onboarding";
import { appendGapReversals } from "./gap-reversals";
import { linkReversals } from "./reversals";
import { recomputeClosedWeeks, type RecomputeOptions } from "./over-limit";
import {
  createExceptionAnnouncer,
  createOverspendAnnouncer,
  needModeFrom,
  percentFrom,
} from "./overspend";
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
  exceptionQuota: number;
};

export function lateSpendOptions(settings: Partial<Record<SettingKey, unknown>>): LateSpendOptions {
  return {
    roundingVnd: roundingFrom(settings),
    needMode: needModeFrom(settings),
    deductionPercent: percentFrom(settings),
    timeZone: timeZoneFrom(settings),
    shares: surplusSettings(settings),
    exceptionQuota: exceptionQuotaFrom(settings),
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
  return endedViewOf(record, cycleId) !== undefined;
}

/** The record as seen by the ended cycle `cycleId`; undefined when that cycle has not ended. */
export function endedViewOf(
  record: SampleBudgetRecord,
  cycleId: string,
): SampleBudgetRecord | undefined {
  return endedViews(record).find((v) => v.cycle.id === cycleId);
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

/**
 * The view as the close of its cycle saw it: everything booked to the cycle, also after its last
 * day while it was still running, except gap spending, which is booked to it only after the close.
 */
function asClosed(view: SampleBudgetRecord): SampleBudgetRecord {
  const gap = new Set(
    view.audit
      .filter((a) => a.detail.awaitingFunds || a.detail.beforeOpening)
      .map((a) => a.detail.transactionId),
  );
  return { ...view, transactions: view.transactions.filter((t) => !gap.has(t.id)) };
}

/** The cycle that followed `cycleId`: a replaced one, the current one or the next draft. */
function followingCycle(record: SampleBudgetRecord, cycleId: string) {
  if (record.cycle.id === cycleId) return record.nextDraft;
  const past = record.pastCycles ?? [];
  const index = past.findIndex((p) => p.cycle.id === cycleId);
  return index < 0 ? undefined : (past[index + 1] ?? record);
}

/**
 * Funds what late spending adds to the excess of a week whose exception the user claimed before
 * it closed (spec 10 section 8), within the contingency balance. A claim released at the close
 * counts again only while the cycle's quota has room. Nothing changes until `apply`.
 */
function lateExceptions(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  categoryId: string,
  options: LateSpendOptions,
) {
  const cycleId = view.cycle.id;
  const claims = record.exceptionClaims.filter((c) => c.cycleId === cycleId);
  let balance = contingencyBalanceOf(asClosed(view));
  let used = claims.filter((c) => c.state !== "released").length;
  const added = new Map<ExceptionClaim, number>();

  const fund = (weekIndex: number, category: string, excessVnd: number) => {
    if (category !== categoryId) return 0;
    const claim = claims.find((c) => c.weekIndex === weekIndex && c.categoryId === category);
    if (!claim) return 0;
    const penalized = record.overspends.find(
      (o) => o.cycleId === cycleId && o.weekIndex === weekIndex && o.categoryId === category,
    )?.excessVnd;
    const vnd = Math.min(Math.max(0, excessVnd - (penalized ?? 0)), balance);
    if (vnd <= 0) return 0;
    if (claim.state === "released") {
      if (used >= options.exceptionQuota) return 0;
      used += 1;
    }
    balance -= vnd;
    added.set(claim, vnd);
    return vnd;
  };

  const apply = (transactionId: string, at: Date) => {
    for (const [claim, addedVnd] of added) {
      claim.state = "applied";
      claim.fundedVnd += addedVnd;
      claim.announced = false;
      record.audit.push({
        at: at.toISOString(),
        userId: record.userId,
        action: "exception_used",
        detail: {
          claimId: claim.id,
          cycleId,
          weekIndex: claim.weekIndex,
          categoryId,
          fundedVnd: claim.fundedVnd,
          addedVnd,
          transactionId,
        },
      });
    }
  };

  return { fund, apply };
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

  // A closed cycle is recomputed with the terms of its close, not with today's settings.
  const terms = { ...options, ...close?.overspendTerms };
  const exceptions = lateExceptions(record, view, categoryId!, terms);
  const weeks = recomputeClosedWeeks(view, fromWeek, { ...terms, fund: exceptions.fund });
  exceptions.apply(txn.id, at);

  for (const week of weeks) {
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
 * `newCategory` is added to that cycle when it has none with the same short code.
 */
export function applyLateSpend(
  record: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
  newCategory?: BudgetCategory,
): boolean {
  const view = endedCycleFor(record, txn.occurredAt, options.timeZone);
  if (!view || view.cycle.id !== txn.cycleId) return false;
  // The list is the cycle's own, shared with the record.
  if (newCategory && !view.categories.some((c) => c.shortCode === newCategory.shortCode)) {
    view.categories.push({ ...newCategory });
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "category_created",
      detail: {
        cycleId: view.cycle.id,
        categoryId: newCategory.id,
        shortCode: newCategory.shortCode,
      },
    });
  }
  bookToEndedCycle(record, view, txn, options, at);
  return true;
}

/**
 * Like `applyLateSpend`, for a purchase whose cycle was already decided: `view` must be
 * `endedViewOf(record, txn.cycleId)`. A later time zone change does not move it elsewhere.
 */
export function bookToEndedCycle(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
) {
  addSpendToCycle(record, view, txn, options, at, () => {
    record.transactions.push({ ...txn });
    linkReversals(record, record.transactions.at(-1)!, at);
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
    // Part of the same change, so money an answer already counted raises no second excess.
    appendGapReversals(record, at, view.cycle.id);
  });
}

/**
 * Applies `add`, which makes `txn` count in its category of the cycle `view`, and what follows from
 * it: closed weeks are recomputed and a closed surplus split gets a correction.
 */
export function addSpendToCycle(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
  add: () => void,
) {
  const before = surplusTotalVnd(asClosed(view));
  add();
  recomputeOverspend(record, view, txn, options, at);
  // After the recompute, which may have funded an exception from the contingency fund. `view`
  // may be a copy of the record, but it reads the same transaction and claim lists.
  const after = surplusTotalVnd(asClosed(view));
  correctSurplus(record, view.cycle.id, txn.id, before - after, options, at);
}

/** Publishes the `overspend.detected` and `exception.used` a late booking of `cycleId` owes. */
export async function announceLateOverspends(
  deps: {
    store: SampleBudgetStore;
    publish: (event: EventEnvelope) => void | Promise<void>;
  },
  userId: string,
  cycleId: string,
  at: Date,
): Promise<void> {
  const record = await deps.store.find(userId);
  const owed = record?.overspends.filter((o) => o.cycleId === cycleId && !o.announced) ?? [];
  const announce = createOverspendAnnouncer(deps);
  for (const week of new Set(owed.map((o) => o.weekIndex))) {
    await announce(userId, cycleId, week, at);
  }
  const used =
    record?.exceptionClaims.filter(
      (c) => c.cycleId === cycleId && c.fundedVnd > 0 && !c.announced,
    ) ?? [];
  const announceExceptions = createExceptionAnnouncer(deps);
  for (const week of new Set(used.map((c) => c.weekIndex))) {
    await announceExceptions(userId, cycleId, week, at);
  }
}
