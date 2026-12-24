import { SETTINGS } from "@my-wife/contracts";
import type {
  CycleSummary as ContractCycleSummary,
  HistoryCategory,
  HistoryTransaction,
  WeekSummary as ContractWeekSummary,
} from "@my-wife/contracts";
import { buildOverLimitList } from "./over-limit";
import type { SampleBudgetRecord } from "./onboarding";
import { weekRows } from "./overspend";
import { TIME_ZONE_SWITCH_SETTING, weekEndsAt, weekNumberIn } from "./cycle-week";
import { weeklyLimitsForRecord } from "./cycle-plan";
import { overlapsSpecialPeriod, type SpecialPeriod } from "./special-periods";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

export type WeekSummary = ContractWeekSummary;
export type CycleSummary = ContractCycleSummary;

/** Facts of `rules` and settings the summaries need; all optional so a missing one reads as none. */
export interface HistoryFacts {
  /** Fault points and the issued fault-tier penalty of a week, keyed by its first day. */
  weekFaults?: ReadonlyMap<string, { points: number; penaltyVnd: number }>;
  /** A week that overlaps one of these is neutral: it is not counted as a clean week. */
  specialPeriods?: readonly SpecialPeriod[];
  /** `trial.weeks`; the registry default when absent. */
  trialWeeks?: number;
}

/** A closed period with the transactions booked to its categories (the sync export, ADR 0098). */
export type WithTransactions<T> = T & { transactions: HistoryTransaction[] };

export interface History {
  /** Newest week first. */
  weeks: WeekSummary[];
  /** Newest cycle first. */
  cycles: CycleSummary[];
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Pure: the instants a week of the record's cycle runs between, as its close fixed them; a
 * boundary with no stored end is where the zone in force then, or `timeZone`, puts it.
 */
function weekWindow(
  record: SampleBudgetRecord & { zoneSwitch?: unknown },
  week: Pick<WeekSummary, "cycleId" | "weekIndex" | "firstDay">,
  timeZone: string = SETTINGS["calendar.time_zone"].default,
): { from: string; to: string } {
  const endOf = (weekIndex: number, lastDay: string) =>
    record.closedWeeks.find((w) => w.cycleId === week.cycleId && w.weekIndex === weekIndex)
      ?.endsAt ?? weekEndsAt(lastDay, timeZone, { [TIME_ZONE_SWITCH_SETTING]: record.zoneSwitch });
  return {
    from: endOf(week.weekIndex - 1, addDays(week.firstDay, -1)),
    to: endOf(week.weekIndex, addDays(week.firstDay, WEEK_DAYS - 1)),
  };
}

/** Pure: the closed weeks of the record's current cycle, oldest first. */
function weekSummaries(
  record: SampleBudgetRecord,
  roundingVnd: number,
  timeZone: string | undefined,
  faults: NonNullable<HistoryFacts["weekFaults"]>,
  specialPeriods: readonly SpecialPeriod[],
): WeekSummary[] {
  const { cycle } = record;
  const closed = [
    ...new Set(record.closedWeeks.filter((w) => w.cycleId === cycle.id).map((w) => w.weekIndex)),
  ].sort((a, b) => a - b);
  const overLimit = buildOverLimitList(record);
  return closed.map((weekIndex): WeekSummary => {
    const firstDay = addDays(cycle.firstDay, (weekIndex - 1) * WEEK_DAYS);
    const rows = weekRows(record, weekIndex, firstDay, roundingVnd, timeZone).filter(
      (r) => r.kind === "variable" && r.priority !== "fund",
    );
    const items = overLimit.filter((i) => i.weekIndex === weekIndex);
    const fault = faults.get(firstDay);
    // Plan order: the order of the cycle's categories. History shows the limit before over-limit
    // deductions (MW-660); `weekRows` carries the reduced one that the week close enforces.
    const categories = record.categories.flatMap((c): HistoryCategory[] => {
      const row = rows.find((r) => r.categoryId === c.id);
      if (!row) return [];
      const limitVnd = weeklyLimitsForRecord(record, c.cycleLimitVnd, roundingVnd)[weekIndex - 1]!;
      // A category with no limit and no spending has nothing to show.
      return limitVnd > 0 || row.spentVnd > 0
        ? [
            {
              categoryId: c.id,
              name: c.name,
              priority: c.priority,
              limitVnd,
              spentVnd: row.spentVnd,
            },
          ]
        : [];
    });
    const { from, to } = weekWindow(record, { cycleId: cycle.id, weekIndex, firstDay }, timeZone);
    return {
      cycleId: cycle.id,
      cycleSequence: cycle.sequence,
      weekIndex,
      firstDay,
      plannedVnd: sum(categories.map((c) => c.limitVnd)),
      spentVnd: sum(categories.map((c) => c.spentVnd)),
      overLimitVnd: sum(items.map((i) => i.excessVnd)),
      penaltyVnd: sum(items.map((i) => i.deductionVnd)),
      faultPoints: fault?.points ?? 0,
      faultPenaltyVnd: fault?.penaltyVnd ?? 0,
      categories,
      // Waived faults leave no points, so a special-mode week is told apart by its time.
      neutral: overlapsSpecialPeriod(specialPeriods, from, to),
    };
  });
}

/** Pure: the per-category figures of several weeks added up, in the order of the first week. */
function addCategories(weeks: readonly WeekSummary[]): HistoryCategory[] {
  const byId = new Map<string, HistoryCategory>();
  for (const category of weeks.flatMap((w) => w.categories)) {
    const seen = byId.get(category.categoryId);
    byId.set(
      category.categoryId,
      seen
        ? {
            ...seen,
            limitVnd: seen.limitVnd + category.limitVnd,
            spentVnd: seen.spentVnd + category.spentVnd,
          }
        : { ...category },
    );
  }
  return [...byId.values()];
}

/**
 * Pure: the summaries of every closed week and of every cycle held in the record, newest first.
 * Only closed weeks count, so a week in progress never shows a partial summary, and only a
 * closed cycle has a cycle summary. An earlier cycle
 * is read with its own categories and plan, so its figures never mix with a later one.
 * `penaltyVnd` is the limit deduction and penalty debt the excess caused; the fault points and
 * the fault-tier penalty (`faultPenaltyVnd`) are facts of `rules`, given in `facts`, and are
 * never added to it. A week without a fact has no fault points and counts as clean.
 */
export function buildHistory(
  record: SampleBudgetRecord,
  roundingVnd: number,
  timeZone?: string,
  facts: HistoryFacts = {},
): History {
  const views: SampleBudgetRecord[] = [
    record,
    ...[...(record.pastCycles ?? [])]
      .reverse()
      .map((past) => ({ ...record, plan: undefined, ...past })),
  ];
  const faults = facts.weekFaults ?? new Map();
  const trialWeeks = facts.trialWeeks ?? SETTINGS["trial.weeks"].default;
  const firstCycleDay = views.map((v) => v.cycle.firstDay).sort()[0] ?? record.cycle.firstDay;
  const trialEnd = addDays(firstCycleDay, trialWeeks * WEEK_DAYS);
  const weeks: WeekSummary[] = [];
  const cycles: CycleSummary[] = [];
  for (const view of views) {
    const { cycle } = view;
    const own = weekSummaries(view, roundingVnd, timeZone, faults, facts.specialPeriods ?? []);
    if (own.length === 0) continue;
    weeks.push(...[...own].reverse());
    // A cycle is a history row once it is closed; its closed weeks are listed meanwhile.
    if (cycle.state !== "closed") continue;
    cycles.push({
      cycleId: cycle.id,
      sequence: cycle.sequence,
      firstDay: cycle.firstDay,
      lastDay: addDays(cycle.firstDay, cycle.weeks * WEEK_DAYS - 1),
      state: cycle.state,
      trial: cycle.firstDay < trialEnd,
      weeksClosed: own.length,
      cleanWeeks: own.filter((w) => w.faultPoints === 0 && !w.neutral).length,
      weeks: cycle.weeks,
      plannedVnd: sum(own.map((w) => w.plannedVnd)),
      spentVnd: sum(own.map((w) => w.spentVnd)),
      overLimitVnd: sum(own.map((w) => w.overLimitVnd)),
      penaltyVnd: sum(own.map((w) => w.penaltyVnd)),
      faultPoints: sum(own.map((w) => w.faultPoints)),
      faultPenaltyVnd: sum(own.map((w) => w.faultPenaltyVnd)),
      categories: addCategories(own),
    });
  }
  return { weeks, cycles };
}

/**
 * Pure: the history with, for each week and cycle, the transactions booked to its categories in
 * its closed weeks, oldest first. A cycle is read with its own categories, as in `buildHistory`.
 */
export function buildHistoryExport(
  record: SampleBudgetRecord,
  roundingVnd: number,
  timeZone?: string,
  facts: HistoryFacts = {},
): { weeks: WithTransactions<WeekSummary>[]; cycles: WithTransactions<CycleSummary>[] } {
  const history = buildHistory(record, roundingVnd, timeZone, facts);
  const cycleOf = (cycleId: string): SampleBudgetRecord =>
    cycleId === record.cycle.id
      ? record
      : (() => {
          const past = (record.pastCycles ?? []).find((p) => p.cycle.id === cycleId)!;
          return { ...record, plan: undefined, ...past };
        })();
  const listed = (week: WeekSummary): HistoryTransaction[] => {
    const view = cycleOf(week.cycleId);
    const ids = new Set(week.categories.map((c) => c.categoryId));
    return record.transactions
      .filter(
        (t) =>
          t.cycleId === week.cycleId &&
          t.categoryId !== null &&
          ids.has(t.categoryId) &&
          weekNumberIn(view, new Date(t.occurredAt), timeZone) === week.weekIndex,
      )
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
      .map((t) => ({
        id: t.id,
        occurredAt: t.occurredAt,
        amountVnd: t.amountVnd,
        direction: t.direction,
        memo: t.memo,
        categoryId: t.categoryId,
      }));
  };
  const byWeek = history.weeks.map((w) => ({ ...w, transactions: listed(w) }));
  return {
    weeks: byWeek,
    cycles: history.cycles.map((c) => ({
      ...c,
      transactions: byWeek
        .filter((w) => w.cycleId === c.cycleId)
        .flatMap((w) => w.transactions)
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
    })),
  };
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** Pure: one 1-based page of `items`. */
export function paginate<T>(items: readonly T[], page: number, pageSize: number): Page<T> {
  const start = (page - 1) * pageSize;
  return { items: items.slice(start, start + pageSize), page, pageSize, total: items.length };
}

export const DEFAULT_HISTORY_PAGE_SIZE = 20;
export const MAX_HISTORY_PAGE_SIZE = 100;

/** Reads `page` and `pageSize` from a query; undefined when either is not a valid integer. */
export function parsePaging(query: unknown): { page: number; pageSize: number } | undefined {
  const q = (query ?? {}) as Record<string, unknown>;
  const read = (v: unknown, fallback: number, max: number) => {
    if (v === undefined) return fallback;
    if (typeof v !== "string" || !/^\d+$/.test(v)) return undefined;
    const n = Number(v);
    return n >= 1 && n <= max ? n : undefined;
  };
  const page = read(q.page, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = read(q.pageSize, DEFAULT_HISTORY_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE);
  return page === undefined || pageSize === undefined ? undefined : { page, pageSize };
}
