import { buildOverLimitList } from "./over-limit";
import type { SampleBudgetRecord } from "./onboarding";
import { weekRows } from "./overspend";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

/** Summary of one closed week (spec 10 section 2, history). Integer VND. */
export interface WeekSummary {
  cycleId: string;
  weekIndex: number;
  firstDay: string;
  /** Sum of the effective weekly limits of the variable categories that can overspend. */
  plannedVnd: number;
  /** Net spending of those categories (refunds restore their category). */
  spentVnd: number;
  /** Sum of the excess over the limits. */
  overLimitVnd: number;
  /** Amount taken from later limits or kept as penalty debt because of the excess. */
  penaltyVnd: number;
}

/** Summary of one cycle: the sum of its closed weeks. */
export interface CycleSummary {
  cycleId: string;
  sequence: number;
  firstDay: string;
  state: string;
  weeksClosed: number;
  weeks: number;
  plannedVnd: number;
  spentVnd: number;
  overLimitVnd: number;
  penaltyVnd: number;
}

export interface History {
  /** Newest week first. */
  weeks: WeekSummary[];
  /** Newest cycle first. */
  cycles: CycleSummary[];
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Pure: the closed weeks of the record's current cycle, oldest first. */
function weekSummaries(
  record: SampleBudgetRecord,
  roundingVnd: number,
  timeZone?: string,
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
    return {
      cycleId: cycle.id,
      weekIndex,
      firstDay,
      plannedVnd: sum(rows.map((r) => r.weeklyLimitVnd)),
      spentVnd: sum(rows.map((r) => r.spentVnd)),
      overLimitVnd: sum(items.map((i) => i.excessVnd)),
      penaltyVnd: sum(items.map((i) => i.deductionVnd)),
    };
  });
}

/**
 * Pure: the summaries of every closed week and of every cycle held in the record, newest first.
 * Only closed weeks count, so a week in progress never shows a partial summary. An earlier cycle
 * is read with its own categories and plan, so its figures never mix with a later one.
 * Penalties are the limit deductions and penalty debt the excess caused; the penalty ledger
 * itself belongs to `rules`.
 */
export function buildHistory(
  record: SampleBudgetRecord,
  roundingVnd: number,
  timeZone?: string,
): History {
  const views: SampleBudgetRecord[] = [
    record,
    ...[...(record.pastCycles ?? [])]
      .reverse()
      .map((past) => ({ ...record, plan: undefined, ...past })),
  ];
  const weeks: WeekSummary[] = [];
  const cycles: CycleSummary[] = [];
  for (const view of views) {
    const { cycle } = view;
    const own = weekSummaries(view, roundingVnd, timeZone);
    if (own.length === 0) continue;
    weeks.push(...[...own].reverse());
    cycles.push({
      cycleId: cycle.id,
      sequence: cycle.sequence,
      firstDay: cycle.firstDay,
      state: cycle.state,
      weeksClosed: own.length,
      weeks: cycle.weeks,
      plannedVnd: sum(own.map((w) => w.plannedVnd)),
      spentVnd: sum(own.map((w) => w.spentVnd)),
      overLimitVnd: sum(own.map((w) => w.overLimitVnd)),
      penaltyVnd: sum(own.map((w) => w.penaltyVnd)),
    });
  }
  return { weeks, cycles };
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
