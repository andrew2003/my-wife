/**
 * Spending of a cycle that already left `running`, known only now because its bank mail came late
 * (MW-438, spec 10 section 8). It is booked to its own cycle and counts in its week, in overspend
 * and in the surplus. A closed surplus split is never edited: a correction is appended to it. No
 * money moves. Time is a parameter; integer VND only.
 */
import { type BudgetCategory, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { weekIndexIn, weekNumberIn, withZoneSwitch, zoneSwitchOf } from "./cycle-week";
import { contingencyBalanceOf, exceptionQuotaFrom, type ExceptionClaim } from "./exceptions";
import { timeZoneFrom, type SampleBudgetRecord, type SampleBudgetStore } from "./onboarding";
import { appendGapReversals, planGapReversals, type GapReversal } from "./gap-reversals";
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
    zoneSwitch: zoneSwitchOf(settings),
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
  categoryIds: ReadonlySet<string>,
  options: Pick<LateSpendOptions, "exceptionQuota">,
) {
  const cycleId = view.cycle.id;
  const claims = record.exceptionClaims.filter((c) => c.cycleId === cycleId);
  let balance = contingencyBalanceOf(asClosed(view));
  let used = claims.filter((c) => c.state !== "released").length;
  const added = new Map<ExceptionClaim, number>();

  const fund = (weekIndex: number, category: string, excessVnd: number) => {
    if (!categoryIds.has(category)) return 0;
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
          categoryId: claim.categoryId,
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
 * Mutates the exception claims of `record` and returns the recomputed closed weeks of the running
 * cycle after a category correction. What the correction adds to the excess of a claimed category
 * is funded like late spending; the caller stores the weeks in the same step.
 */
export function recomputeCorrectedWeeks(
  record: SampleBudgetRecord,
  categoryIds: ReadonlySet<string>,
  fromWeek: number,
  transactionId: string,
  options: LateSpendOptions,
  at: Date,
) {
  const exceptions = lateExceptions(record, record, categoryIds, options);
  const weeks = recomputeClosedWeeks(record, fromWeek, { ...options, fund: exceptions.fund });
  exceptions.apply(transactionId, at);
  return weeks;
}

/**
 * Recomputes the closed weeks of `categoryIds` from `fromWeek` on, over the ledger as it is now.
 * Only weeks whose excess changed are touched; an excess, with its deduction or debt, is raised,
 * lowered or removed. `transactionId` names the cause in the audit records.
 */
function recomputeOverspend(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  categoryIds: ReadonlySet<string>,
  fromWeek: number,
  transactionId: string,
  options: LateSpendOptions,
  at: Date,
) {
  const cycleId = view.cycle.id;
  const close = record.cycleCloses.find((c) => c.cycleId === cycleId);

  // A closed cycle is recomputed with the terms of its close, not with today's settings.
  const terms = { ...options, ...close?.overspendTerms };
  const exceptions = lateExceptions(record, view, categoryIds, terms);
  const weeks = recomputeClosedWeeks(view, fromWeek, { ...terms, fund: exceptions.fund });
  exceptions.apply(transactionId, at);

  for (const categoryId of categoryIds) {
    const mine = (x: { cycleId: string; categoryId: string }) =>
      x.cycleId === cycleId && x.categoryId === categoryId;
    for (const { weekIndex, outcome } of weeks) {
      const previous = record.overspends.find((o) => mine(o) && o.weekIndex === weekIndex);
      const found = outcome.overspends.find((o) => o.categoryId === categoryId);
      if (found?.excessVnd === previous?.excessVnd) continue;
      record.overspends = record.overspends.filter((o) => o !== previous);
      if (found) record.overspends.push({ ...found });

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
        if (after > before) {
          settleAddedExcess(record, view, close, categoryId, after - before, at);
        } else {
          removeSettledExcess(
            record,
            view,
            close,
            categoryId,
            before - after,
            transactionId,
            options,
            at,
          );
        }
      }
      record.audit.push({
        at: at.toISOString(),
        userId: record.userId,
        action: "overspend_recomputed",
        detail: {
          cycleId,
          weekIndex,
          transactionId,
          toCategoryId: categoryId,
          excessBeforeVnd: previous?.excessVnd ?? 0,
          excessAfterVnd: found?.excessVnd ?? 0,
          deductionBeforeVnd: before,
          deductionAfterVnd: after,
        },
      });
    }
  }
}

/**
 * Takes `vnd` off the deduction of the last week: first from the penalty debt, then from what was
 * carried into the first week of the next cycle, which is recomputed if it closed meanwhile.
 */
function removeSettledExcess(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  close: CycleCloseRecord | undefined,
  categoryId: string,
  vnd: number,
  transactionId: string,
  options: LateSpendOptions,
  at: Date,
) {
  if (vnd <= 0) return;
  const cycleId = view.cycle.id;
  const mine = (x: { cycleId: string; categoryId: string }) =>
    x.cycleId === cycleId && x.categoryId === categoryId;
  let left = vnd;
  const take = (amountVnd: number) => {
    const taken = Math.min(amountVnd, left);
    left -= taken;
    return taken;
  };
  for (const debt of record.penaltyDebts.filter(mine)) debt.amountVnd -= take(debt.amountVnd);
  record.penaltyDebts = record.penaltyDebts.filter((d) => d.amountVnd > 0);
  const debtVnd = vnd - left;
  if (!close) return;

  const next = followingCycle(record, cycleId);
  const code = view.categories.find((c) => c.id === categoryId)?.shortCode;
  const target = next?.categories.find((c) => c.shortCode === code);
  let deductedVnd = 0;
  for (const carried of (close.carriedExcess ?? []).filter(mine)) {
    const taken = take(carried.amountVnd);
    carried.amountVnd -= taken;
    deductedVnd += taken;
  }
  if (close.carriedExcess) {
    close.carriedExcess = close.carriedExcess.filter((c) => c.amountVnd > 0);
  }
  let owed = deductedVnd;
  for (const a of record.limitAdjustments) {
    if (a.categoryId !== target?.id || a.weekIndex !== 1) continue;
    const taken = Math.min(a.deductionVnd, owed);
    a.deductionVnd -= taken;
    owed -= taken;
  }
  record.limitAdjustments = record.limitAdjustments.filter((a) => a.deductionVnd > 0);
  record.audit.push({
    at: at.toISOString(),
    userId: record.userId,
    action: "last_week_excess_settled",
    detail: { cycleId, deductedVnd: -deductedVnd, debtVnd: -debtVnd },
  });

  if (deductedVnd === 0 || !next || !target) return;
  const nextView = next.cycle.id === record.cycle.id ? record : endedViewOf(record, next.cycle.id);
  if (!nextView) return;
  settleClosedWeeks(record, nextView, 1, transactionId, options, at, () => [target.id]);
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

/**
 * Appends the new surplus split of a closed cycle; the split of the close stays as it was.
 * `reducedVnd` is negative when spending was taken back.
 */
function correctSurplus(
  record: SampleBudgetRecord,
  cycleId: string,
  transactionId: string,
  reducedVnd: number,
  options: LateSpendOptions,
  at: Date,
) {
  const close = record.cycleCloses.find((c) => c.cycleId === cycleId);
  if (!close || reducedVnd === 0) return;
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
  });
}

/**
 * Applies `add`, which makes `txn` count in its category of the cycle `view`, and what follows from
 * it: closed weeks are recomputed and a closed surplus split gets a correction. An answer to a
 * balance gap that `txn` explains is reversed in the same step, so its money is penalised once.
 */
export function addSpendToCycle(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
  add: () => void,
) {
  const fromWeek = weekIndexIn(
    withZoneSwitch(view, options.zoneSwitch),
    new Date(txn.occurredAt),
    options.timeZone,
  );
  settleClosedWeeks(record, view, fromWeek, txn.id, options, at, () => {
    add();
    // Read after `add`: a booking by deadline gives the transaction its category there.
    return [txn.categoryId!];
  });
}

/**
 * Books money into the running cycle with `add`. A week that already closed is recomputed the same
 * way as after a category correction (#1564); uncategorised money counts in no week yet.
 */
export function addSpendToRunningCycle(
  record: SampleBudgetRecord,
  txn: TransactionRecord,
  options: LateSpendOptions,
  at: Date,
  add: () => void,
) {
  const week = weekIndexIn(
    withZoneSwitch(record, options.zoneSwitch),
    new Date(txn.occurredAt),
    options.timeZone,
  );
  const closed =
    !!txn.categoryId &&
    (record.closedWeeks ?? []).some((w) => w.cycleId === record.cycle.id && w.weekIndex >= week);
  if (closed) addSpendToCycle(record, record, txn, options, at, add);
  else add();
}

/**
 * Runs `change` on the ledger of `view`, reverses the gap answers of that cycle it explains,
 * recomputes the closed weeks of every category concerned and corrects a closed surplus split.
 */
function settleClosedWeeks(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  fromWeek: number,
  transactionId: string,
  options: LateSpendOptions,
  at: Date,
  /** Changes the ledger and names the categories it changed. */
  change: () => readonly string[],
) {
  const before = surplusTotalVnd(asClosed(view));
  const categoryIds = new Set(change());
  const reversals = appendGapReversals(record, at, view.cycle.id);
  const touched = touchedBy(record, view, reversals, options);
  for (const id of touched.categoryIds) categoryIds.add(id);
  const from = Math.min(fromWeek, ...touched.weeks);
  recomputeOverspend(record, view, categoryIds, from, transactionId, options, at);
  // After the recompute, which may have funded an exception from the contingency fund. `view`
  // may be a copy of the record, but it reads the same transaction and claim lists.
  const reducedVnd = before - surplusTotalVnd(asClosed(view));
  // Spending alone never raises a surplus; only a reversal does.
  if (reducedVnd > 0 || reversals.length > 0) {
    correctSurplus(record, view.cycle.id, transactionId, reducedVnd, options, at);
  }
}

/**
 * The categories and first weeks `reversals` can change: those of the answers, and of the spending
 * of their periods, which may be the money that explains them.
 */
function touchedBy(
  record: SampleBudgetRecord,
  view: SampleBudgetRecord,
  reversals: readonly GapReversal[],
  { timeZone, zoneSwitch }: LateSpendOptions,
) {
  const categoryIds = new Set<string>();
  const weeks: number[] = [];
  for (const { answer } of reversals) {
    const since = answer.balanceGap!.previousAt;
    weeks.push(weekIndexIn(withZoneSwitch(view, zoneSwitch), new Date(since), timeZone));
    categoryIds.add(answer.categoryId!);
    for (const t of record.transactions) {
      if (
        t.cycleId === view.cycle.id &&
        t.direction === "out" &&
        t.categoryId !== null &&
        t.bankAccountId === answer.bankAccountId &&
        Date.parse(t.occurredAt) > Date.parse(since) &&
        Date.parse(t.occurredAt) <= Date.parse(answer.occurredAt)
      ) {
        categoryIds.add(t.categoryId);
      }
    }
  }
  return { categoryIds, weeks };
}

/**
 * Mutates the record: reverses every gap answer that booked money explains and recomputes what
 * that changes, in the running cycle and in an ended one (spec 12 section 3: there is no appeal
 * window). The reversing entries are appended; nothing booked is edited.
 */
export function reverseGapAnswers(
  record: SampleBudgetRecord,
  options: LateSpendOptions,
  at: Date,
): void {
  for (const { answer } of planGapReversals(record)) {
    const { cycleId } = answer;
    const view =
      cycleId === record.cycle.id && record.cycle.state === "running"
        ? record
        : endedViewOf(record, cycleId);
    if (!view) {
      appendGapReversals(record, at, cycleId);
      continue;
    }
    // A second answer of the same cycle was reversed by the first pass: nothing is left to do.
    if (!planGapReversals(record).some((p) => p.answer.cycleId === cycleId)) continue;
    const fromWeek = view.cycle.weeks;
    settleClosedWeeks(record, view, fromWeek, answer.id, options, at, () => []);
  }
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
