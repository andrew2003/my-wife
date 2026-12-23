import {
  SETTINGS,
  type CategoryCorrectionWeek,
  type OverLimitItem as OverLimitReadItem,
  type BudgetCategory,
  type EventEnvelope,
  type SettingKey,
} from "@my-wife/contracts";
import { deductionOf } from "./deduction";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { roundingFrom } from "./overview";
import {
  detectOverspends,
  percentFrom,
  weekRows,
  type LimitAdjustment,
  type NeedOverspendMode,
  type OverspendRecord,
  type PenaltyDebt,
  type WeekCloseOutcome,
} from "./overspend";
import { weekIndexIn, weekNumberIn } from "./cycle-week";
import { timeZoneFrom } from "./onboarding";
import { announceLateOverspends } from "./late-spend";

export { deductionOf };

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

/** One row of the over-limit list (spec 12 section 3). Integer VND. */
export interface OverLimitItem {
  cycleId: string;
  weekIndex: number;
  categoryId: string;
  priority: BudgetCategory["priority"];
  weeklyLimitVnd: number;
  spentVnd: number;
  excessVnd: number;
  /** Amount taken from the same category's limit later (or recorded as penalty debt). */
  deductionVnd: number;
  /** The week whose limit was reduced, or null when nothing was deducted or it became debt. */
  deductedFromWeekIndex: number | null;
  /**
   * True when the excess is of the last week of the cycle and was recorded as penalty debt; false
   * when it was deducted from the first week of the next cycle.
   */
  penaltyDebt: boolean;
}

/** Pure: the deduction caused by one overspend, read from the adjustments and debts it created. */
function deductionOfRecord(
  o: OverspendRecord,
  weeks: number,
  adjustments: readonly LimitAdjustment[],
  debts: readonly PenaltyDebt[],
): number {
  if (o.weekIndex >= weeks) {
    return debts
      .filter((d) => d.cycleId === o.cycleId && d.categoryId === o.categoryId)
      .reduce((sum, d) => sum + d.amountVnd, 0);
  }
  return adjustments
    .filter((a) => a.categoryId === o.categoryId && a.weekIndex === o.weekIndex + 1)
    .reduce((sum, a) => sum + a.deductionVnd, 0);
}

/**
 * Pure: the over-limit list of the running cycle, oldest week first. It shows every closed week's
 * excess and the deduction it caused; it never changes anything.
 */
export function buildOverLimitList(record: SampleBudgetRecord): OverLimitItem[] {
  // Excess moved to the next cycle at the close is no longer a debt but is still this penalty.
  const carried = record.cycleCloses.flatMap((c) => c.carriedExcess ?? []);
  return record.overspends
    .filter((o) => o.cycleId === record.cycle.id)
    .map((o) => {
      const deductionVnd = deductionOfRecord(o, record.cycle.weeks, record.limitAdjustments, [
        ...record.penaltyDebts,
        ...carried,
      ]);
      const last = o.weekIndex >= record.cycle.weeks;
      return {
        cycleId: o.cycleId,
        weekIndex: o.weekIndex,
        categoryId: o.categoryId,
        priority: o.priority,
        weeklyLimitVnd: o.weeklyLimitVnd,
        spentVnd: o.spentVnd,
        excessVnd: o.excessVnd,
        deductionVnd,
        deductedFromWeekIndex: deductionVnd > 0 && !last ? o.weekIndex + 1 : null,
        penaltyDebt:
          deductionVnd > 0 &&
          last &&
          !carried.some((d) => d.cycleId === o.cycleId && d.categoryId === o.categoryId),
      };
    })
    .sort((a, b) => a.weekIndex - b.weekIndex || a.categoryId.localeCompare(b.categoryId));
}

const dayPlus = (day: string, days: number) =>
  new Date(dayStart(day) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Pure: the over-limit list of the running cycle and of every earlier one, newest cycle first and
 * oldest week first within a cycle, with the category name and short code of that cycle, the
 * receipts behind the excess and the dates of the week and of the week whose limit was cut.
 */
export function buildOverLimitRead(
  record: SampleBudgetRecord,
  timeZone?: string,
): OverLimitReadItem[] {
  // A deduction carries no cycle id. One into week `w` of a category the running cycle also
  // overspent in week `w - 1` is the running cycle's, so an earlier cycle never reads it.
  const runningOwns = (a: LimitAdjustment) =>
    record.overspends.some(
      (o) =>
        o.cycleId === record.cycle.id &&
        o.categoryId === a.categoryId &&
        o.weekIndex === a.weekIndex - 1,
    );
  const views: SampleBudgetRecord[] = [
    record,
    ...[...(record.pastCycles ?? [])].reverse().map((past) => ({
      ...record,
      plan: undefined,
      ...past,
      limitAdjustments: record.limitAdjustments.filter((a) => !runningOwns(a)),
    })),
  ];
  return views.flatMap((view) =>
    buildOverLimitList(view).map((item): OverLimitReadItem => {
      const category = view.categories.find((c) => c.id === item.categoryId);
      const firstDay = dayPlus(view.cycle.firstDay, (item.weekIndex - 1) * WEEK_DAYS);
      const receiptCount = record.transactions.filter(
        (t) =>
          t.cycleId === view.cycle.id &&
          t.direction === "out" &&
          t.categoryId === item.categoryId &&
          weekNumberIn(view, new Date(t.occurredAt), timeZone) === item.weekIndex,
      ).length;
      return {
        ...item,
        cycleSequence: view.cycle.sequence,
        weekFirstDay: firstDay,
        weekLastDay: dayPlus(firstDay, WEEK_DAYS - 1),
        categoryName: category?.name ?? item.categoryId,
        shortCode: category?.shortCode ?? item.categoryId,
        deductedFromWeekFirstDay:
          item.deductedFromWeekIndex === null ? null : dayPlus(firstDay, WEEK_DAYS),
        receiptCount,
      };
    }),
  );
}

/**
 * Pure: the closed week of a transaction after a correction, with its total excess and its
 * over-limit rows; null when the transaction is unknown or its week is still open.
 */
export function buildCorrectionWeek(
  record: SampleBudgetRecord,
  transactionId: string,
  timeZone?: string,
): CategoryCorrectionWeek | null {
  const txn = record.transactions.find((t) => t.id === transactionId);
  if (!txn || txn.cycleId !== record.cycle.id) return null;
  const weekIndex = weekIndexIn(record, new Date(txn.occurredAt), timeZone);
  if (!record.closedWeeks.some((w) => w.cycleId === record.cycle.id && w.weekIndex >= weekIndex)) {
    return null;
  }
  const items = buildOverLimitRead(record, timeZone).filter(
    (i) => i.cycleId === record.cycle.id && i.weekIndex === weekIndex,
  );
  return {
    cycleId: record.cycle.id,
    weekIndex,
    excessVnd: items.reduce((total, i) => total + i.excessVnd, 0),
    items,
  };
}

/** The recomputed result of one closed week, with the totals before and after for the audit. */
export interface WeekRecompute {
  weekIndex: number;
  outcome: Pick<WeekCloseOutcome, "overspends" | "adjustments" | "debts">;
  excessBeforeVnd: number;
  excessAfterVnd: number;
  deductionBeforeVnd: number;
  deductionAfterVnd: number;
}

export interface RecomputeOptions {
  roundingVnd: number;
  needMode: NeedOverspendMode;
  deductionPercent: number;
  /** The user's time zone; the registry default when omitted. */
  timeZone?: string;
  /**
   * Further contingency funding of an excess that remains, asked week by week in order, so it
   * also shapes the limits of the weeks after.
   */
  fund?: (weekIndex: number, categoryId: string, excessVnd: number) => number;
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/**
 * Pure: recomputes the excess and the deduction of every closed week from `fromWeek` on, after a
 * transaction changed category. Weeks run in order because a changed deduction moves the next
 * week's limit. Exceptions already applied keep their funded amount. Nothing here reads a clock.
 */
export function recomputeClosedWeeks(
  record: SampleBudgetRecord,
  fromWeek: number,
  options: RecomputeOptions,
): WeekRecompute[] {
  const cycleId = record.cycle.id;
  const closed = new Set(
    record.closedWeeks.filter((w) => w.cycleId === cycleId).map((w) => w.weekIndex),
  );
  // Deductions into week `fromWeek + 1` and later all derive from the weeks being recomputed;
  // the ones into week 1 come from the previous cycle and stay.
  let adjustments = record.limitAdjustments.filter((a) => a.weekIndex <= fromWeek);
  const results: WeekRecompute[] = [];
  for (let week = fromWeek; week <= record.cycle.weeks; week += 1) {
    if (!closed.has(week)) continue;
    const firstDay = new Date(dayStart(record.cycle.firstDay) + (week - 1) * WEEK_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10);
    const rows = weekRows(
      { ...record, limitAdjustments: adjustments },
      week,
      firstDay,
      options.roundingVnd,
      options.timeZone,
    );
    const funded = new Map<string, number>();
    for (const c of record.exceptionClaims) {
      if (c.cycleId === cycleId && c.weekIndex === week && c.state === "applied") {
        funded.set(c.categoryId, (funded.get(c.categoryId) ?? 0) + c.fundedVnd);
      }
    }
    const previous = record.overspends.filter((o) => o.cycleId === cycleId && o.weekIndex === week);
    const isLastWeek = week >= record.cycle.weeks;
    const found = detectOverspends(rows, options.needMode, options.deductionPercent)
      .map((f) => {
        const left = Math.max(0, f.excessVnd - (funded.get(f.categoryId) ?? 0));
        const excessVnd = left - (options.fund?.(week, f.categoryId, left) ?? 0);
        return {
          ...f,
          excessVnd,
          deductionVnd: f.deductionVnd > 0 ? deductionOf(excessVnd, options.deductionPercent) : 0,
        };
      })
      .filter((f) => f.excessVnd > 0);
    const overspends: OverspendRecord[] = found.map((f) => {
      const before = previous.find((o) => o.categoryId === f.categoryId);
      return {
        id: before?.id ?? `os-${cycleId}-${week}-${f.categoryId}`,
        cycleId,
        weekIndex: week,
        categoryId: f.categoryId,
        priority: f.priority,
        weeklyLimitVnd: f.weeklyLimitVnd,
        spentVnd: f.spentVnd,
        excessVnd: f.excessVnd,
        announced: before !== undefined && before.excessVnd === f.excessVnd && before.announced,
      };
    });
    const next: LimitAdjustment[] = found
      .filter((f) => f.deductionVnd > 0 && !isLastWeek)
      .map((f) => ({
        categoryId: f.categoryId,
        weekIndex: week + 1,
        deductionVnd: f.deductionVnd,
      }));
    const debts: PenaltyDebt[] = found
      .filter((f) => f.deductionVnd > 0 && isLastWeek)
      .map((f) => ({ cycleId, categoryId: f.categoryId, amountVnd: f.deductionVnd }));
    adjustments = [...adjustments, ...next];
    results.push({
      weekIndex: week,
      outcome: { overspends, adjustments: next, debts },
      excessBeforeVnd: sum(previous.map((o) => o.excessVnd)),
      excessAfterVnd: sum(overspends.map((o) => o.excessVnd)),
      deductionBeforeVnd: sum(
        previous.map((o) =>
          deductionOfRecord(o, record.cycle.weeks, record.limitAdjustments, record.penaltyDebts),
        ),
      ),
      deductionAfterVnd: sum([
        ...next.map((a) => a.deductionVnd),
        ...debts.map((d) => d.amountVnd),
      ]),
    });
  }
  return results;
}

/**
 * Mutates the record: replaces what the closed weeks of the running cycle hold with their
 * recomputed outcome, with an audit record each naming the cause.
 */
export function applyRecomputedWeeks(
  record: SampleBudgetRecord,
  weeks: readonly WeekRecompute[],
  at: Date,
  cause: { transactionId: string; fromCategoryId: string; toCategoryId: string },
): void {
  const cycleId = record.cycle.id;
  const userId = record.userId;
  for (const w of weeks) {
    if (!record.closedWeeks.some((c) => c.cycleId === cycleId && c.weekIndex === w.weekIndex)) {
      continue;
    }
    record.overspends = record.overspends.filter(
      (o) => !(o.cycleId === cycleId && o.weekIndex === w.weekIndex),
    );
    record.overspends.push(...w.outcome.overspends.map((o) => ({ ...o })));
    if (w.weekIndex >= record.cycle.weeks) {
      record.penaltyDebts = record.penaltyDebts.filter((d) => d.cycleId !== cycleId);
      record.penaltyDebts.push(...w.outcome.debts.map((d) => ({ ...d })));
    } else {
      // Adjustments carry no cycle id; the category ids tell this cycle's from earlier ones.
      const current = new Set(record.categories.map((c) => c.id));
      record.limitAdjustments = record.limitAdjustments.filter(
        (a) => a.weekIndex !== w.weekIndex + 1 || !current.has(a.categoryId),
      );
      record.limitAdjustments.push(...w.outcome.adjustments.map((a) => ({ ...a })));
    }
    record.audit.push({
      at: at.toISOString(),
      userId,
      action: "overspend_recomputed",
      detail: {
        cycleId,
        weekIndex: w.weekIndex,
        ...cause,
        excessBeforeVnd: w.excessBeforeVnd,
        excessAfterVnd: w.excessAfterVnd,
        deductionBeforeVnd: w.deductionBeforeVnd,
        deductionAfterVnd: w.deductionAfterVnd,
      },
    });
  }
}

export type ReclassifyResult =
  "reclassified" | "unchanged" | "not_found" | "category_not_found" | "not_allowed";

export interface TransactionReclassifierDeps {
  store: SampleBudgetStore;
  now: () => Date;
  /** Sends `overspend.detected` for an overspend a correction creates in a closed week. */
  publish?: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
}

/**
 * Corrects the category of a booked transaction (spec 12 section 3). The change is audited; when
 * the transaction's week has already closed, the excess and the next-week deduction of that week
 * and of every later closed week are recomputed with an audit record each. There is no appeal
 * window: the correction is the only path. Repeating a correction changes nothing.
 */
export function createTransactionReclassifier(deps: TransactionReclassifierDeps) {
  return async function reclassify(
    userId: string,
    transactionId: string,
    categoryId: string,
  ): Promise<ReclassifyResult> {
    const at = deps.now();
    const changed = await deps.store.reclassifyTransaction(userId, transactionId, categoryId, at);
    if (changed.status !== "reclassified") return changed.status;

    const record = await deps.store.find(userId);
    if (!record) return "not_found";
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const timeZone = timeZoneFrom(settings);
    const week = weekIndexIn(record, new Date(changed.transaction.occurredAt), timeZone);
    if (!record.closedWeeks.some((w) => w.cycleId === record.cycle.id && w.weekIndex >= week)) {
      return "reclassified";
    }
    const mode = settings["penalty.need_overspend_mode"];
    const weeks = recomputeClosedWeeks(record, week, {
      roundingVnd: roundingFrom(settings),
      needMode:
        mode === "warn_only" || mode === "penalize"
          ? mode
          : SETTINGS["penalty.need_overspend_mode"].default,
      deductionPercent: percentFrom(settings),
      timeZone,
    });
    await deps.store.applyWeekRecompute(userId, record.cycle.id, weeks, at, {
      transactionId,
      fromCategoryId: changed.fromCategoryId,
      toCategoryId: categoryId,
    });
    // Unannounced overspends only: an unchanged excess keeps its flag, so a repeat sends nothing.
    if (deps.publish) {
      await announceLateOverspends(
        { store: deps.store, publish: deps.publish },
        userId,
        record.cycle.id,
        at,
      );
    }
    return "reclassified";
  };
}
