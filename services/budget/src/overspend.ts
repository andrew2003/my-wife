import {
  SETTINGS,
  type BudgetCategory,
  type EventEnvelope,
  type SettingKey,
} from "@my-wife/contracts";
import { timeZoneFrom, type SampleBudgetRecord, type SampleBudgetStore } from "./onboarding";
import {
  weekEndsAt,
  weekNumberIn,
  withZoneSwitch,
  zoneSwitchOf,
  type CycleWeeks,
} from "./cycle-week";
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
  /** The first instant after the closed week, kept with it. */
  endsAt?: string;
}

/** A `week.closed` event that arrived before the week had ended for the user. */
export interface DeferredWeekClose {
  event: EventEnvelope;
  /** The closing instant of the week, fixed when the event arrived. */
  endsAt: string;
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

/** Computes the settlement from the record as it is at the moment of the close. */
export type SettleExcess = (record: SampleBudgetRecord) => ReturnType<typeof settleLastWeekExcess>;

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

/** The user's `penalty.need_overspend_mode`; an invalid value falls back to the default. */
export function needModeFrom(settings: Partial<Record<SettingKey, unknown>>): NeedOverspendMode {
  const mode = settings["penalty.need_overspend_mode"];
  return mode === "warn_only" || mode === "penalize"
    ? mode
    : SETTINGS["penalty.need_overspend_mode"].default;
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
 * Pure: per-category limit and spending of one week (local dates in `timeZone`).
 * The limit already carries the deductions of earlier weeks; refunds restore their category.
 */
export function weekRows(
  record: SampleBudgetRecord & Pick<CycleWeeks, "zoneSwitch">,
  weekIndex: number,
  firstDay: string,
  roundingVnd: number,
  timeZone: string = SETTINGS["calendar.time_zone"].default,
): WeeklyCategoryRow[] {
  // The first day of the cycle as the closed week's first day implies it.
  const cycle = {
    id: record.cycle.id,
    firstDay: new Date(dayStart(firstDay) - (weekIndex - 1) * WEEK_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10),
  };
  const inWeek = (occurredAt: string) =>
    weekNumberIn(
      { cycle, closedWeeks: record.closedWeeks, zoneSwitch: record.zoneSwitch },
      new Date(occurredAt),
      timeZone,
    ) === weekIndex;
  return record.categories.map((c) => {
    const base = weeklyLimitsForRecord(record, c.cycleLimitVnd, roundingVnd)[weekIndex - 1]!;
    const spentVnd = netSpentWhere(record, c.id, inWeek);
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
  /**
   * For a week closed long after it ended: judge overdue receivables as of the end of the week,
   * not as of now, so a later due debt is not booked into it.
   */
  writeOffAsOfWeekEnd?: boolean;
}

/**
 * Publishes `overspend.detected` for every overspend of the week still owed. A failed publish
 * releases the claim, so a later call sends it.
 */
export function createOverspendAnnouncer(deps: Pick<WeekClosedDeps, "store" | "publish">) {
  return async (userId: string, cycleId: string, weekIndex: number, at: Date) => {
    try {
      // Again until nothing is owed: a late booking may replace a record while it is sent.
      for (;;) {
        const owed = await deps.store.claimOverspends(userId, cycleId, weekIndex);
        if (owed.length === 0) return;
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
          await deps.store.markOverspendAnnounced(userId, o.id, o.excessVnd);
        }
      }
    } catch (err) {
      await deps.store.releaseOverspendClaims(userId, cycleId, weekIndex);
      throw err;
    }
  };
}

/** Publishes `exception.used` for every applied exception of the week still owed, like above. */
export function createExceptionAnnouncer(deps: Pick<WeekClosedDeps, "store" | "publish">) {
  return async (userId: string, cycleId: string, weekIndex: number, at: Date) => {
    try {
      for (;;) {
        const owed = await deps.store.claimExceptionAnnouncements(userId, cycleId, weekIndex);
        if (owed.length === 0) return;
        for (const c of owed) {
          await deps.publish(exceptionUsedEvent(userId, c, at));
          await deps.store.markExceptionAnnounced(userId, c.id, c.fundedVnd);
        }
      }
    } catch (err) {
      await deps.store.releaseExceptionClaims(userId, cycleId, weekIndex);
      throw err;
    }
  };
}

function createWeekCloser(deps: WeekClosedDeps) {
  const announce = createOverspendAnnouncer(deps);
  const announceExceptions = createExceptionAnnouncer(deps);

  const compute = (
    record: SampleBudgetRecord,
    weekIndex: number,
    firstDay: string,
    roundingVnd: number,
    needMode: NeedOverspendMode,
    deductionPercent: number,
    timeZone: string,
    newId: (categoryId: string) => string,
  ): WeekCloseOutcome => {
    const rows = weekRows(record, weekIndex, firstDay, roundingVnd, timeZone);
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

  /** The record and the closing instant of the week a `week.closed` names, or undefined. */
  const locate = async (event: EventEnvelope) => {
    if (event.type !== "week.closed") return;
    const { payload } = event as EventEnvelope<"week.closed">;
    const record = await deps.store.find(event.userId);
    if (!record || record.cycle.state !== "running") return;

    const weekIndex =
      payload.weekIndexInCycle ?? weekIndexOf(record.cycle.firstDay, payload.firstDay);
    if (weekIndex === undefined || weekIndex < 1 || weekIndex > record.cycle.weeks) return;
    // A late close of an earlier cycle's week must not close the same week number of this one.
    const lastDay = new Date(dayStart(payload.firstDay) + (WEEK_DAYS - 1) * DAY_MS)
      .toISOString()
      .slice(0, 10);
    if (lastDay < record.cycle.firstDay) return;
    const settings = (await deps.readSettings?.(event.userId)) ?? {};
    const fixed =
      record.closedWeeks.find((w) => w.cycleId === record.cycle.id && w.weekIndex === weekIndex)
        ?.endsAt ??
      (await deps.store.listDeferredWeekCloses()).find((d) => d.event.id === event.id)?.endsAt;
    const endsAt = fixed ?? weekEndsAt(lastDay, timeZoneFrom(settings), settings);
    return { payload, record, weekIndex, settings, endsAt };
  };

  const close = async (
    event: EventEnvelope,
    {
      payload,
      record,
      weekIndex,
      settings,
      endsAt,
    }: NonNullable<Awaited<ReturnType<typeof locate>>>,
  ): Promise<void> => {
    const cycleId = record.cycle.id;

    // Overdue receivables become expenses before the week is compared with its limits (spec 10
    // section 6); booked at the last instant of the closing week so they count in it.
    await writeOffOverdueReceivables(
      { store: deps.store, now: deps.now, newId, publish: deps.publish, settings },
      event.userId,
      deps.now(),
      new Date(Date.parse(endsAt) - 1),
      deps.writeOffAsOfWeekEnd ? new Date(endsAt) : undefined,
    );
    const fresh = (await deps.store.find(event.userId)) ?? record;
    const rounding = settings["budget.weekly_limit_rounding_vnd"];
    const mode = settings["penalty.need_overspend_mode"];
    const closedWeeks = [
      ...fresh.closedWeeks.filter((w) => w.cycleId !== cycleId || w.weekIndex !== weekIndex),
      { cycleId, weekIndex, endsAt },
    ];
    const outcome = compute(
      withZoneSwitch({ ...fresh, closedWeeks }, zoneSwitchOf(settings)),
      weekIndex,
      payload.firstDay,
      Number.isSafeInteger(rounding) && (rounding as number) > 0
        ? (rounding as number)
        : SETTINGS["budget.weekly_limit_rounding_vnd"].default,
      mode === "warn_only" || mode === "penalize"
        ? mode
        : SETTINGS["penalty.need_overspend_mode"].default,
      percentFrom(settings),
      timeZoneFrom(settings),
      (categoryId) => `os-${cycleId}-${weekIndex}-${categoryId}`,
    );

    const at = deps.now();
    const result = await deps.store.closeWeek(
      event.userId,
      cycleId,
      weekIndex,
      { ...outcome, endsAt },
      at,
    );
    if (result === "not_running") return;
    // Also on `duplicate`: a first delivery whose publish failed leaves events owed.
    await announce(event.userId, cycleId, weekIndex, at);
    await announceExceptions(event.userId, cycleId, weekIndex, at);
  };
  return { locate, close };
}

/**
 * Handles `week.closed` from schedule (spec 10 section 8). For each category, spending of the
 * closed week (local dates in the user's time zone) is compared with the effective weekly limit.
 * The result, the deductions and an audit record are stored atomically once per (cycle, week); a
 * second delivery detects nothing. `overspend.detected` has the deterministic id
 * `overspend-<cycleId>-<weekIndex>-<categoryId>`; a failed publish is retried by the next
 * delivery, never by detecting twice. `schedule` closes at Monday 00:00 UTC, which west of UTC is
 * before the week has ended: such a close is kept for `createDueWeekCloses`. Time is a parameter:
 * nothing here reads the clock.
 */
export function createWeekClosedHandler(deps: WeekClosedDeps) {
  const { locate, close } = createWeekCloser(deps);
  return async function onWeekClosed(event: EventEnvelope): Promise<void> {
    const week = await locate(event);
    if (!week) return;
    const at = deps.now().getTime();
    const boundary = dayStart(week.payload.firstDay) + WEEK_DAYS * DAY_MS;
    // Before the UTC boundary the close is not the scheduled one and is applied as asked.
    if (at >= boundary && at < Date.parse(week.endsAt)) {
      await deps.store.deferWeekClose({ event, endsAt: week.endsAt });
      return;
    }
    await close(event, week);
  };
}

/**
 * Applies the kept week closes whose week has ended at `now`. One that fails stays for the next
 * call, so call it on a technical tick.
 */
export function createDueWeekCloses(
  deps: WeekClosedDeps & { onError?: (err: unknown, eventId: string) => void },
) {
  const { locate, close } = createWeekCloser(deps);
  return async (now: Date): Promise<void> => {
    for (const { event, endsAt } of await deps.store.listDeferredWeekCloses()) {
      if (now.getTime() < Date.parse(endsAt)) continue;
      try {
        const week = await locate(event);
        if (week) await close(event, week);
        await deps.store.removeDeferredWeekClose(event.id);
      } catch (err) {
        deps.onError?.(err, event.id);
      }
    }
  };
}
