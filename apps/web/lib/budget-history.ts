import {
  BudgetHistoryCyclesResponseSchema,
  BudgetHistoryWeeksResponseSchema,
  SheetPeriodExportsResponseSchema,
  SheetPeriodExportRequestSchema,
  type CycleSummary,
  type HistoryCategory,
  type SheetPeriodExport,
  type SheetPeriodExportRequest,
  type SheetPeriodMode,
  type WeekSummary,
} from "@my-wife/contracts";
import { shiftDay } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const HISTORY_MODES = ["cycle", "week"] as const satisfies readonly SheetPeriodMode[];
export type HistoryMode = (typeof HISTORY_MODES)[number];

/** The mode of `?mode=`; anything else lists by cycle. */
export function parseHistoryMode(raw: string | undefined): HistoryMode {
  return HISTORY_MODES.find((mode) => mode === raw) ?? "cycle";
}

/** The address of the history tab in one mode. */
export function historyTabUrl(mode: HistoryMode): string {
  return `/budget?tab=history&mode=${mode}`;
}

const PAGE_SIZE = 100;
/** A safety bound: 50 pages of 100 periods are far more than any budget history. */
const MAX_PAGES = 50;

export type HistoryItems = CycleSummary[] | WeekSummary[];
export type HistoryResult =
  { status: "ready"; items: HistoryItems } | { status: "empty" } | { status: "error" };

/** Reads every closed period of a mode, newest first; the route is paged, the list is not. */
export async function loadHistory(
  mode: HistoryMode,
  doFetch: FetchLike = fetch,
): Promise<HistoryResult> {
  const route = mode === "cycle" ? "cycles" : "weeks";
  const schema =
    mode === "cycle" ? BudgetHistoryCyclesResponseSchema : BudgetHistoryWeeksResponseSchema;
  const items: HistoryItems = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const url = `/api/budget/history/${route}?page=${page}&pageSize=${PAGE_SIZE}`;
      const res = await doFetch(url, { cache: "no-store" });
      const parsed = schema.safeParse(await res.json());
      if (!parsed.success) return { status: "error" };
      if (!parsed.data.ok) {
        // No cycle at all is an empty history, not a failure.
        return res.status === 404 && parsed.data.error.code === "budget.cycle_not_found"
          ? { status: "empty" }
          : { status: "error" };
      }
      if (!res.ok) return { status: "error" };
      const { items: batch, total } = parsed.data.data;
      (items as (CycleSummary | WeekSummary)[]).push(...batch);
      if (items.length >= total || batch.length === 0) break;
    }
  } catch {
    return { status: "error" };
  }
  return items.length === 0 ? { status: "empty" } : { status: "ready", items };
}

/** Key of one period: a cycle by its id, a week by its cycle id and its index. */
export function periodKey(mode: HistoryMode, cycleId: string, weekIndex: number | null): string {
  return mode === "cycle" ? `cycle:${cycleId}` : `week:${cycleId}:${weekIndex ?? ""}`;
}

/** What one list row shows; titles and sub-lines are locale keys with their parameters. */
export interface HistoryRow {
  key: string;
  mode: HistoryMode;
  cycleId: string;
  weekIndex: number | null;
  titleKey: string;
  titleParams: Record<string, string | number>;
  subKey: string;
  subParams: Record<string, string | number>;
  plannedVnd: number;
  spentVnd: number;
  /** The fault-tier penalty of rules; the over-limit deduction is never shown here. */
  penaltyVnd: number;
  categories: HistoryCategory[];
}

const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** A week's days: one month is written once ("16 – 22/11"), two months in full. */
export function weekRange(first: string): { from: string; to: string } {
  const last = shiftDay(first, 6);
  const from = dayMonth(first);
  const to = dayMonth(last);
  return { from: from.slice(3) === to.slice(3) ? from.slice(0, 2) : from, to };
}

/** The list rows of one mode; `currentCycleId` is the running cycle, or null when unknown. */
export function historyRows(
  mode: HistoryMode,
  items: HistoryItems,
  currentCycleId: string | null,
): HistoryRow[] {
  if (mode === "cycle")
    return (items as CycleSummary[]).map((c) => ({
      key: periodKey("cycle", c.cycleId, null),
      mode,
      cycleId: c.cycleId,
      weekIndex: null,
      titleKey: "budget.history.cycle.title",
      titleParams: {
        sequence: c.sequence,
        from: dayMonth(c.firstDay),
        to: dayMonth(c.lastDay),
      },
      subKey: c.trial
        ? "budget.history.cycle.sub_trial"
        : c.cleanWeeks === 1
          ? "budget.history.cycle.sub_one"
          : "budget.history.cycle.sub",
      subParams: { date: dayMonth(c.lastDay), weeks: c.cleanWeeks },
      plannedVnd: c.plannedVnd,
      spentVnd: c.spentVnd,
      penaltyVnd: c.faultPenaltyVnd,
      categories: c.categories,
    }));
  return (items as WeekSummary[]).map((w) => {
    // A special-mode week is neutral: never a clean week, whatever its points are.
    const sub = w.neutral
      ? { none: "sub_special", one: "sub_special_faults_one", many: "sub_special_faults" }
      : { none: "sub_clean", one: "sub_faults_one", many: "sub_faults" };
    const current = w.cycleId === currentCycleId;
    return {
      key: periodKey("week", w.cycleId, w.weekIndex),
      mode,
      cycleId: w.cycleId,
      weekIndex: w.weekIndex,
      titleKey: current ? "budget.history.week.title_current" : "budget.history.week.title",
      titleParams: { week: w.weekIndex, sequence: w.cycleSequence, ...weekRange(w.firstDay) },
      subKey: `budget.history.week.${
        w.faultPoints === 0 ? sub.none : w.faultPoints === 1 ? sub.one : sub.many
      }`,
      subParams: { points: w.faultPoints },
      plannedVnd: w.plannedVnd,
      spentVnd: w.spentVnd,
      penaltyVnd: w.faultPenaltyVnd,
      categories: w.categories,
    };
  });
}

/** Display subtraction only: the budget of a period minus what was spent; may be negative. */
export function leftOverVnd(row: { plannedVnd: number; spentVnd: number }): number {
  return row.plannedVnd - row.spentVnd;
}

/** Every exported period of the user; a failed read is an empty list (exports show as not done). */
export async function loadPeriodExports(doFetch: FetchLike = fetch): Promise<SheetPeriodExport[]> {
  try {
    const res = await doFetch("/api/sync/export/periods", { cache: "no-store" });
    if (!res.ok) return [];
    const parsed = SheetPeriodExportsResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok ? parsed.data.data.periods : [];
  } catch {
    return [];
  }
}

const isHttps = (url: string) => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

/** The spreadsheet address of each exported period, by period key; only https addresses are linked. */
export function exportUrls(periods: SheetPeriodExport[]): Record<string, string> {
  return Object.fromEntries(
    periods
      .filter((p) => isHttps(p.url))
      .map((p) => [periodKey(p.mode, p.cycleId, p.weekIndex), p.url] as const),
  );
}

const KNOWN_REFUSALS = new Set([
  "not_linked",
  "source_unavailable",
  "export_failed",
  "period_not_found",
]);

/** Locale key of the line shown for a refusal code; unknown codes use the generic line. */
export function exportErrorKey(code: string): string {
  return KNOWN_REFUSALS.has(code) ? `budget.history.error.${code}` : "budget.history.error.generic";
}

export type ExportResult = { ok: true } | { ok: false; errorKey: string };

/** Exports one period, or every listed period of the mode when no `cycleId` is given. */
export async function exportPeriod(
  request: SheetPeriodExportRequest,
  doFetch: FetchLike = fetch,
): Promise<ExportResult> {
  const failed = { ok: false, errorKey: exportErrorKey("") } as const;
  try {
    const res = await doFetch("/api/sync/export/periods", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(SheetPeriodExportRequestSchema.parse(request)),
    });
    const parsed = SheetPeriodExportsResponseSchema.safeParse(await res.json());
    if (!parsed.success) return failed;
    if (parsed.data.ok) return res.ok ? { ok: true } : failed;
    return { ok: false, errorKey: exportErrorKey(parsed.data.error.code) };
  } catch {
    return failed;
  }
}
