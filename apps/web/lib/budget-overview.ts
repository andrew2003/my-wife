import {
  AnswerUnknownExpenseRequestSchema,
  AnswerUnknownExpenseResponseSchema,
  BudgetOverviewResponseSchema,
  GetSettingsResponseSchema,
  ListPenaltiesResponseSchema,
  SETTINGS,
  type AnomalyView,
  type BudgetOverviewResponse,
  type PenaltyLedgerEntry,
} from "@my-wife/contracts";
import type { z } from "zod";
import { localDayAndTime } from "./dashboard";
import { shiftDay } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type Anomaly = AnomalyView;
export type Overview = Extract<BudgetOverviewResponse, { ok: true }>["data"];

export type OverviewResult =
  { status: "ready"; overview: Overview } | { status: "empty" } | { status: "error" };

/** Cycle states that have spending to show. */
const SHOWN_STATES = new Set(["running", "closing"]);

/** Reads the budget overview of the current cycle; `empty` when the cycle has no spending. */
export async function loadOverview(doFetch: FetchLike = fetch): Promise<OverviewResult> {
  const res = await readOverview(doFetch);
  if (res.status !== "ready" || SHOWN_STATES.has(res.overview.cycle.state)) return res;
  return { status: "empty" };
}

export type AnomaliesResult =
  { status: "ready"; anomalies: Anomaly[] } | { status: "empty" } | { status: "error" };

/**
 * Reads the open anomalies in every cycle state: a late receipt kept by `budget` must be seen
 * while no cycle is running.
 */
export async function loadAnomalies(doFetch: FetchLike = fetch): Promise<AnomaliesResult> {
  const res = await readOverview(doFetch);
  if (res.status !== "ready") return res;
  const { anomalies } = res.overview;
  return anomalies.length === 0 ? { status: "empty" } : { status: "ready", anomalies };
}

/** Reads the budget overview through the gateway, whatever the cycle state. */
export async function readOverview(doFetch: FetchLike): Promise<OverviewResult> {
  try {
    const res = await doFetch("/api/budget/overview", { cache: "no-store" });
    if (res.status === 404) return { status: "empty" };
    if (!res.ok) return { status: "error" };
    const parsed = BudgetOverviewResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    return { status: "ready", overview: parsed.data.data };
  } catch {
    return { status: "error" };
  }
}

export type PenaltiesResult =
  { status: "loading" } | { status: "ready"; due: PenaltyLedgerEntry[] } | { status: "error" };

/** Reads the penalty ledger and keeps the entries that are due. */
export async function loadPenalties(doFetch: FetchLike = fetch): Promise<PenaltiesResult> {
  try {
    const res = await doFetch("/api/penalties", { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const parsed = ListPenaltiesResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    return { status: "ready", due: parsed.data.data.penalties.filter((p) => p.status === "due") };
  } catch {
    return { status: "error" };
  }
}

/** Reads `calendar.time_zone`; falls back to the registry default when unreadable or invalid. */
export async function loadTimeZone(doFetch: FetchLike = fetch): Promise<string> {
  const fallback = SETTINGS["calendar.time_zone"].default;
  try {
    const res = await doFetch("/api/settings", { cache: "no-store" });
    if (!res.ok) return fallback;
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return fallback;
    const zone = parsed.data.data.values["calendar.time_zone"];
    if (typeof zone !== "string") return fallback;
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return zone;
    } catch {
      return fallback;
    }
  } catch {
    return fallback;
  }
}

export const BUDGET_TABS = [
  "overview",
  "transactions",
  "unusual",
  "penalties",
  "debts",
  "history",
] as const;
export type BudgetTab = (typeof BUDGET_TABS)[number];

/** The tab of `?tab=`; anything else is the overview. */
export function parseBudgetTab(raw: string | undefined): BudgetTab {
  return BUDGET_TABS.find((tab) => tab === raw) ?? "overview";
}

const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** A date as `DD/MM` in the user's zone. */
export function localDayMonth(iso: string, zone: string): string {
  return dayMonth(localDayAndTime(new Date(iso), zone).day);
}

/** First and last day of a cycle as `DD/MM`. */
export function cycleRange(cycle: { firstDay: string; weeks: number }): {
  from: string;
  to: string;
} {
  return {
    from: dayMonth(cycle.firstDay),
    to: dayMonth(shiftDay(cycle.firstDay, 7 * cycle.weeks - 1)),
  };
}

/** Share of a limit already used, for a bar only: 0 to 100, and 0 when there is no limit. */
export function barPercent(used: number, limit: number): number {
  return limit > 0 ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : 0;
}

/** The due penalty with the earliest due date; one without a date comes last. */
export function duePenalty(due: PenaltyLedgerEntry[]): PenaltyLedgerEntry | null {
  const time = (p: PenaltyLedgerEntry) => (p.dueDate ? Date.parse(p.dueDate) : Infinity);
  return due.slice().sort((a, b) => time(a) - time(b))[0] ?? null;
}

type Transaction = Overview["transactions"][number];
export type UnknownExpense = NonNullable<AnomalyView["expense"]>;

export type TodayRow = { id: string; time: string; occurredAt: string } & (
  { kind: "booked"; transaction: Transaction } | { kind: "unknown"; expense: UnknownExpense }
);

/**
 * Whether the service adds this row to `todaySpentVnd`: an outgoing payment of the current cycle
 * that sits in a category, or a foreign card payment that has none yet (ADR 0061). Transfers
 * between own accounts and other money without a category are not spending.
 */
function isSpending(overview: Overview, t: Transaction): boolean {
  if (t.direction !== "out" || t.cycleId !== overview.cycle.id) return false;
  if (t.categoryId === null) return t.transactionType === "foreign_card";
  return overview.categories.some((c) => c.category.id === t.categoryId);
}

/** Today's spending in the user's zone, booked rows and open unknown expenses, newest first. */
export function todayRows(overview: Overview, zone: string, now: Date): TodayRow[] {
  const today = localDayAndTime(now, zone).day;
  const at = (iso: string) => localDayAndTime(new Date(iso), zone);
  const rows: TodayRow[] = [];
  for (const transaction of overview.transactions) {
    const { day, time } = at(transaction.occurredAt);
    if (day === today && isSpending(overview, transaction))
      rows.push({
        kind: "booked",
        id: transaction.id,
        time,
        occurredAt: transaction.occurredAt,
        transaction,
      });
  }
  for (const { id, expense } of overview.anomalies) {
    if (!expense) continue;
    const { day, time } = at(expense.occurredAt);
    if (day === today)
      rows.push({ kind: "unknown", id, time, occurredAt: expense.occurredAt, expense });
  }
  return rows.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
}

/**
 * The facts of the companion remark, all integers. With no week limit there is no percentage
 * to state, so there are no facts and the service answers with its fallback.
 */
export function budgetFacts(overview: Overview): Record<string, number> | null {
  if (overview.weekLimitVnd <= 0) return null;
  const expenses = overview.anomalies.flatMap((a) => (a.expense ? [a.expense] : []));
  return {
    weekPercent: Math.floor((overview.weekSpentVnd * 100) / overview.weekLimitVnd),
    unknownCount: expenses.length,
    unknownVnd: expenses.reduce((sum, e) => sum + e.amountVnd, 0),
  };
}

const ANSWER_REFUSALS: Readonly<Record<string, string>> = {
  "budget.category_not_offered": "budget.overview.unknown.error.category_not_offered",
  "budget.anomaly_not_found": "budget.overview.unknown.error.anomaly_not_found",
  "budget.anomaly_already_answered": "budget.overview.unknown.error.anomaly_already_answered",
  "budget.cycle_not_running": "budget.overview.unknown.error.cycle_not_running",
};

export type AnswerResult = { ok: true } | { ok: false; errorKey: string };

/** Answers an open unknown expense with one of the offered categories. */
export async function answerUnknownExpense(
  anomalyId: string,
  categoryId: string,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  const failed = { ok: false, errorKey: "budget.overview.unknown.error.generic" } as const;
  try {
    const body: z.infer<typeof AnswerUnknownExpenseRequestSchema> = { categoryId };
    const res = await doFetch(`/api/budget/anomalies/${encodeURIComponent(anomalyId)}/category`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = AnswerUnknownExpenseResponseSchema.safeParse(await res.json());
    if (!parsed.success) return failed;
    if (parsed.data.ok) return res.ok ? { ok: true } : failed;
    const errorKey = ANSWER_REFUSALS[parsed.data.error.code];
    return errorKey ? { ok: false, errorKey } : failed;
  } catch {
    return failed;
  }
}
