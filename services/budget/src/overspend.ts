import {
  SETTINGS,
  type BudgetCategory,
  type EventEnvelope,
  type SettingKey,
} from "@my-wife/contracts";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { deductionOf } from "./deduction";
import { weeklyLimitsForRecord } from "./cycle-plan";
import { writeOffOverdueReceivables } from "./debts";
import {
  applyExceptions,
  contingencyBalanceOf,
  exceptionUsedEvent,
  type AppliedException,
} from "./exceptions";

/** An overspend found when a week closed (spec 10 section 8). Integer VND. */
export interface OverspendRecord {
  id: string;
  cycleId: string;
  weekIndex: number;
  categoryId: string;
  priority: BudgetCategory["priority"];
  weeklyLimitVnd: number;
  spentVnd: number;
  excessVnd: number;
  /** False until `overspend.detected` was published, so a failed publish is retried. */
  announced: boolean;
}

/** A deduction from the weekly limit of a category in a later week. */
export interface LimitAdjustment {
  categoryId: string;
  weekIndex: number;
  deductionVnd: number;
}

/** Overspend of the last week of a cycle, kept as penalty debt (no next week to deduct from). */
export interface PenaltyDebt {
  cycleId: string;
  categoryId: string;
  amountVnd: number;
}

export interface WeekCloseOutcome {
  overspends: OverspendRecord[];
  adjustments: LimitAdjustment[];
  debts: PenaltyDebt[];
  /** Exceptions applied at this close: the excess funded from the contingency fund. */
  exceptions: AppliedException[];
}

export type NeedOverspendMode = "penalize" | "warn_only";

export interface WeeklyCategoryRow {
  categoryId: string;
  priority: BudgetCategory["priority"];
  kind: BudgetCategory["kind"];
  weeklyLimitVnd: number;
  spentVnd: number;
}

export interface OverspendFinding extends WeeklyCategoryRow {
  excessVnd: number;
  /** Amount taken from the limit of the same category later; 0 when only a warning applies. */
  deductionVnd: number;
}

/**
 * Pure: `excess = max(0, spent - weekly_limit)` per variable category that is not a `fund`
 * (spec 10 section 8). A `need` overspend with `warn_only` is reported but not deducted. The
 * penalty amount itself is decided by `rules`; `budget` only reports the facts and moves the limit.
 */
export function detectOverspends(
  rows: readonly WeeklyCategoryRow[],
  needMode: NeedOverspendMode,
  deductionPercent: number = SETTINGS["penalty.overspend_percent"].default,
): OverspendFinding[] {
  const findings: OverspendFinding[] = [];
  for (const row of rows) {
    if (row.kind !== "variable" || row.priority === "fund") continue;
    const excessVnd = Math.max(0, row.spentVnd - row.weeklyLimitVnd);
    if (excessVnd === 0) continue;
    const warnOnly = row.priority === "need" && needMode === "warn_only";
    findings.push({
      ...row,
      excessVnd,
      deductionVnd: warnOnly ? 0 : deductionOf(excessVnd, deductionPercent),
    });
  }
  return findings;
}

/**
 * Pure: settles the last-week excess of a closing cycle (spec 10 section 8). A debt whose
 * category (matched by short code) exists in the next cycle becomes a deduction from that
 * category's first week; every other debt stays penalty debt. Integer VND: the amounts of the
 * two results always sum to the input.
 */
export function settleLastWeekExcess(
  debts: readonly PenaltyDebt[],
  currentCategories: readonly { categoryId: string; shortCode: string }[],
  nextCategories: readonly { categoryId: string; shortCode: string }[] | undefined,
): { adjustments: LimitAdjustment[]; remainingDebts: PenaltyDebt[] } {
  const adjustments: LimitAdjustment[] = [];
  const remainingDebts: PenaltyDebt[] = [];
  for (const debt of debts) {
    const code = currentCategories.find((c) => c.categoryId === debt.categoryId)?.shortCode;
    const target = code ? nextCategories?.find((c) => c.shortCode === code) : undefined;
    if (target) {
      adjustments.push({
        categoryId: target.categoryId,
        weekIndex: 1,
        deductionVnd: debt.amountVnd,
      });
    } else {
      remainingDebts.push({ ...debt });
    }
  }
  return { adjustments, remainingDebts };
}

/** Pure: the weekly limit after the deductions caused by earlier overspends; never below 0. */
export function effectiveWeeklyLimit(
  baseLimitVnd: number,
  categoryId: string,
  weekIndex: number,
  adjustments: readonly LimitAdjustment[],
): number {
  const deducted = adjustments
    .filter((a) => a.categoryId === categoryId && a.weekIndex === weekIndex)
    .reduce((sum, a) => sum + a.deductionVnd, 0);
  return Math.max(0, baseLimitVnd - deducted);
}

/** The user's deduction percent (`penalty.overspend_percent`); an invalid value falls back to the default. */
export function percentFrom(settings: Partial<Record<SettingKey, unknown>>): number {
  const value = settings["penalty.overspend_percent"];
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 100
    ? (value as number)
    : SETTINGS["penalty.overspend_percent"].default;
}

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

/** Week index (1-based) of a week starting on `firstDay` inside the cycle, or undefined. */
export function weekIndexOf(cycleFirstDay: string, firstDay: string): number | undefined {
  const days = Math.round((dayStart(firstDay) - dayStart(cycleFirstDay)) / DAY_MS);
  if (!Number.isFinite(days) || days < 0 || days % WEEK_DAYS !== 0) return undefined;
  return days / WEEK_DAYS + 1;
}

/** Pure: `netSpentWhere` for the instants in `[start, end)` (epoch ms). */
export function netSpentVnd(
  record: Pick<SampleBudgetRecord, "cycle" | "transactions">,
  categoryId: string,
  start: number,
  end: number,
): number {
  return netSpentWhere(record, categoryId, (occurredAt) => {
    const at = Date.parse(occurredAt);
    return at >= start && at < end;
  });
}

/**
 * Pure: spending of one category of the current cycle, over the transactions whose instant
 * `isInWindow` accepts. A refund restores the category by `restoredVnd` (spec 10 section 5); one
 * linked to an original outside this cycle restores nothing, as in `getCategoryBalances`. Never
 * below 0.
 */
export function netSpentWhere(
  record: Pick<SampleBudgetRecord, "cycle" | "transactions">,
  categoryId: string,
  isInWindow: (occurredAt: string) => boolean,
): number {
  const inCategory = record.transactions.filter(
    (t) => t.cycleId === record.cycle.id && t.categoryId === categoryId,
  );
  const inWindow = inCategory.filter((t) => isInWindow(t.occurredAt));
  const outVnd = inWindow
    .filter((t) => t.direction === "out")
    .reduce((sum, t) => sum + t.amountVnd, 0);
  const restoredVnd = inWindow
    .filter(
      (t) =>
        t.transactionType === "refund" &&
        (!t.refundOfTransactionId || inCategory.some((o) => o.id === t.refundOfTransactionId)),
    )
    .reduce((sum, t) => sum + (t.restoredVnd ?? 0), 0);
  return Math.max(0, outVnd - restoredVnd);
}

/**
 * Pure: per-category limit and spending of one week (UTC days, as schedule defines the week).
 * The limit already carries the deductions of earlier weeks; refunds restore their category.
 */
export function weekRows(
  record: SampleBudgetRecord,
  weekIndex: number,
  firstDay: string,
  roundingVnd: number,
): WeeklyCategoryRow[] {
  const start = dayStart(firstDay);
  const end = start + WEEK_DAYS * DAY_MS;
  return record.categories.map((c) => {
    const base = weeklyLimitsForRecord(record, c.cycleLimitVnd, roundingVnd)[weekIndex - 1]!;
    const spentVnd = netSpentVnd(record, c.id, start, end);
    return {
      categoryId: c.id,
      priority: c.priority,
      kind: c.kind,
      weeklyLimitVnd: effectiveWeeklyLimit(base, c.id, weekIndex, record.limitAdjustments),
      spentVnd,
    };
  });
}

export interface WeekClosedDeps {
  store: SampleBudgetStore;
  now: () => Date;
  publish: (event: EventEnvelope) => void | Promise<void>;
  /** Reads the user's settings (identity); missing or invalid keys fall back to registry defaults. */
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /** Ids for the transactions of written-off debts; defaults to random UUIDs. */
  newId?: () => string;
}

/**
 * Handles `week.closed` from schedule (spec 10 section 8). For each category, spending of the
 * closed week (UTC days, as schedule defines the week) is compared with the effective weekly
 * limit. The result, the deductions and an audit record are stored atomically once per
 * (cycle, week); a second delivery detects nothing. `overspend.detected` has the deterministic
 * id `overspend-<cycleId>-<weekIndex>-<categoryId>`; a failed publish is retried by the next
 * delivery, never by detecting twice. Time is a parameter: nothing here reads the clock.
 */
export function createWeekClosedHandler(deps: WeekClosedDeps) {
  const announce = async (userId: string, cycleId: string, weekIndex: number, at: Date) => {
    const owed = await deps.store.claimOverspends(userId, cycleId, weekIndex);
    try {
      for (const o of owed) {
        await deps.publish({
          id: `overspend-${cycleId}-${weekIndex}-${o.categoryId}`,
          type: "overspend.detected",
          occurredAt: at.toISOString(),
          userId,
          schemaVersion: 1,
          payload: {
            cycleId,
            weekIndex,
            categoryId: o.categoryId,
            priority: o.priority,
            weeklyLimitVnd: o.weeklyLimitVnd,
            spentVnd: o.spentVnd,
            excessVnd: o.excessVnd,
          },
        } as EventEnvelope);
        await deps.store.markOverspendAnnounced(userId, o.id);
      }
    } catch (err) {
      await deps.store.releaseOverspendClaims(userId, cycleId, weekIndex);
      throw err;
    }
  };

  const announceExceptions = async (
    userId: string,
    cycleId: string,
    weekIndex: number,
    at: Date,
  ) => {
    const owed = await deps.store.claimExceptionAnnouncements(userId, cycleId, weekIndex);
    try {
      for (const c of owed) {
        await deps.publish(exceptionUsedEvent(userId, c, at));
        await deps.store.markExceptionAnnounced(userId, c.id);
      }
    } catch (err) {
      await deps.store.releaseExceptionClaims(userId, cycleId, weekIndex);
      throw err;
    }
  };

  const compute = (
    record: SampleBudgetRecord,
    weekIndex: number,
    firstDay: string,
    roundingVnd: number,
    needMode: NeedOverspendMode,
    deductionPercent: number,
    newId: (categoryId: string) => string,
  ): WeekCloseOutcome => {
    const rows = weekRows(record, weekIndex, firstDay, roundingVnd);
    // Exceptions claimed before the close fund the excess from the contingency fund; the funded
    // part is neither penalized nor deducted from a later limit (spec 10 section 8).
    const claimed = new Set(
      record.exceptionClaims
        .filter(
          (c) =>
            c.cycleId === record.cycle.id && c.weekIndex === weekIndex && c.state === "claimed",
        )
        .map((c) => c.categoryId),
    );
    const { findings: found, funded } = applyExceptions(
      detectOverspends(rows, needMode, deductionPercent),
      claimed,
      contingencyBalanceOf(record),
      deductionPercent,
    );
    const isLastWeek = weekIndex >= record.cycle.weeks;
    return {
      overspends: found.map((f) => ({
        id: newId(f.categoryId),
        cycleId: record.cycle.id,
        weekIndex,
        categoryId: f.categoryId,
        priority: f.priority,
        weeklyLimitVnd: f.weeklyLimitVnd,
        spentVnd: f.spentVnd,
        excessVnd: f.excessVnd,
        announced: false,
      })),
      adjustments: found
        .filter((f) => f.deductionVnd > 0 && !isLastWeek)
        .map((f) => ({
          categoryId: f.categoryId,
          weekIndex: weekIndex + 1,
          deductionVnd: f.deductionVnd,
        })),
      debts: found
        .filter((f) => f.deductionVnd > 0 && isLastWeek)
        .map((f) => ({
          cycleId: record.cycle.id,
          categoryId: f.categoryId,
          amountVnd: f.deductionVnd,
        })),
      exceptions: funded.filter((e) => e.fundedVnd > 0),
    };
  };

  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  return async function onWeekClosed(event: EventEnvelope): Promise<void> {
    if (event.type !== "week.closed") return;
    const { payload } = event as EventEnvelope<"week.closed">;
    const record = await deps.store.find(event.userId);
    if (!record || record.cycle.state !== "running") return;

    const weekIndex =
      payload.weekIndexInCycle ?? weekIndexOf(record.cycle.firstDay, payload.firstDay);
    if (weekIndex === undefined || weekIndex < 1 || weekIndex > record.cycle.weeks) return;
    const cycleId = record.cycle.id;

    const settings = (await deps.readSettings?.(event.userId)) ?? {};
    // Overdue receivables become expenses before the week is compared with its limits (spec 10
    // section 6); booked at the end of the closing week so they count in it.
    await writeOffOverdueReceivables(
      { store: deps.store, now: deps.now, newId, publish: deps.publish, settings },
      event.userId,
      deps.now(),
      new Date(dayStart(payload.firstDay) + WEEK_DAYS * DAY_MS - 1),
    );
    const fresh = (await deps.store.find(event.userId)) ?? record;
    const rounding = settings["budget.weekly_limit_rounding_vnd"];
    const mode = settings["penalty.need_overspend_mode"];
    const outcome = compute(
      fresh,
      weekIndex,
      payload.firstDay,
      Number.isSafeInteger(rounding) && (rounding as number) > 0
        ? (rounding as number)
        : SETTINGS["budget.weekly_limit_rounding_vnd"].default,
      mode === "warn_only" || mode === "penalize"
        ? mode
        : SETTINGS["penalty.need_overspend_mode"].default,
      percentFrom(settings),
      (categoryId) => `os-${cycleId}-${weekIndex}-${categoryId}`,
    );

    const at = deps.now();
    const result = await deps.store.closeWeek(event.userId, cycleId, weekIndex, outcome, at);
    if (result === "not_running") return;
    // Also on `duplicate`: a first delivery whose publish failed leaves events owed.
    await announce(event.userId, cycleId, weekIndex, at);
    await announceExceptions(event.userId, cycleId, weekIndex, at);
  };
}
