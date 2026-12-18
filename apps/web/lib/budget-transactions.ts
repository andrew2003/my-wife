import { historyTabUrl, type HistoryMode } from "./budget-history";
import { cycleRange, type BudgetTab, type Overview, type UnknownExpense } from "./budget-overview";
import { localDayAndTime } from "./dashboard";
import { shiftDay } from "./schedule-screen";

export const TX_RANGES = ["day", "week", "cycle"] as const;
export type TxRange = (typeof TX_RANGES)[number];

/** The range of `?range=`; anything else is the day. */
export function parseTxRange(raw: string | undefined): TxRange {
  return TX_RANGES.find((range) => range === raw) ?? "day";
}

/** The address of a budget tab; the transactions tab has a range, the history tab a mode. */
export function budgetTabUrl(tab: BudgetTab, range: TxRange, mode: HistoryMode = "cycle"): string {
  if (tab === "history") return historyTabUrl(mode);
  return `/budget?tab=${tab}${tab === "transactions" ? `&range=${range}` : ""}`;
}

/** First and last local day (`YYYY-MM-DD`) of the current week of the cycle. */
function weekBounds(overview: Overview): { first: string; last: string } {
  const first = shiftDay(overview.cycle.firstDay, 7 * (overview.weekIndex - 1));
  return { first, last: shiftDay(first, 6) };
}

/** First and last day of the current week or of the cycle, as `DD/MM`. */
export function rangeDates(overview: Overview, range: "week" | "cycle") {
  if (range === "cycle") return cycleRange(overview.cycle);
  return cycleRange({ firstDay: weekBounds(overview).first, weeks: 1 });
}

export type TxRow = { id: string; day: string; time: string; occurredAt: string } & (
  | { kind: "booked"; transaction: Overview["transactions"][number] }
  | { kind: "unknown"; expense: UnknownExpense }
);

/**
 * Every transaction of the range, both directions, plus the open unknown expenses, newest first.
 * Days are local days in the user's zone.
 */
export function rangeRows(overview: Overview, range: TxRange, zone: string, now: Date): TxRow[] {
  const today = localDayAndTime(now, zone).day;
  const week = weekBounds(overview);
  const at = (iso: string) => localDayAndTime(new Date(iso), zone);
  const rows: TxRow[] = [];
  for (const transaction of overview.transactions) {
    if (transaction.cycleId !== overview.cycle.id) continue;
    const { day, time } = at(transaction.occurredAt);
    if (range === "day" && day !== today) continue;
    if (range === "week" && transaction.weekIndex !== overview.weekIndex) continue;
    const { id, occurredAt } = transaction;
    rows.push({ kind: "booked", id, day, time, occurredAt, transaction });
  }
  for (const { id, expense } of overview.anomalies) {
    if (!expense) continue;
    const { day, time } = at(expense.occurredAt);
    if (range === "day" && day !== today) continue;
    if (range === "week" && (day < week.first || day > week.last)) continue;
    rows.push({ kind: "unknown", id, day, time, occurredAt: expense.occurredAt, expense });
  }
  return rows.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
}

/** Rows that are already newest first, cut into local days. */
export function dayGroups(rows: TxRow[]): { day: string; rows: TxRow[] }[] {
  const groups: { day: string; rows: TxRow[] }[] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last?.day === row.day) last.rows.push(row);
    else groups.push({ day: row.day, rows: [row] });
  }
  return groups;
}
