import {
  dayGroups,
  rangeDates,
  rangeRows,
  TX_RANGES,
  type TxRange,
  type TxRow,
} from "../lib/budget-transactions";
import type { Overview } from "../lib/budget-overview";
import { localDayAndTime } from "../lib/dashboard";
import { formatVnd } from "../lib/money-input";
import { weekdayIndex, WEEKDAYS } from "../lib/schedule-screen";
import { ScrollArea } from "./ui";

type Translate = (key: string, params?: Record<string, string | number>) => string;

export interface TransactionsProps {
  overview: Overview;
  range: TxRange;
  zone: string;
  now: Date;
  t: Translate;
  onRange: (range: TxRange) => void;
}

/** The Transactions tab of the `Budget` artboard: read-only rows of a day, week or cycle. */
export function BudgetTransactions(props: TransactionsProps) {
  const { overview, range, zone, now, t } = props;
  const rows = rangeRows(overview, range, zone, now);
  const today = localDayAndTime(now, zone).day;
  const dayLabel = (day: string) =>
    t(day === today ? "budget.transactions.day.today" : "budget.transactions.day.label", {
      weekday: t(`schedule.weekday_long.${WEEKDAYS[weekdayIndex(day)]}`),
      date: `${day.slice(8, 10)}/${day.slice(5, 7)}`,
    });
  return (
    <section className="budget-card budget-ledger">
      <div className="budget-card-head">
        <h2>{t("budget.transactions.title")}</h2>
        <div
          role="group"
          aria-label={t("budget.transactions.range.label")}
          className="budget-range"
        >
          {TX_RANGES.map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === range}
              onClick={() => props.onRange(id)}
            >
              {t(`budget.transactions.range.${id}`)}
            </button>
          ))}
        </div>
      </div>
      <p className="budget-summary">{summary(props, rows.length)}</p>
      <ScrollArea
        label={t("budget.transactions.list_label")}
        maxHeight="320px"
        className="budget-list-ledger"
      >
        {rows.length === 0 ? (
          <p className="budget-note">{t("budget.transactions.empty")}</p>
        ) : (
          dayGroups(rows).map((group) => (
            <div key={group.day} className="budget-day">
              <h3>{dayLabel(group.day)}</h3>
              {group.rows.map((row) => (
                <Row key={row.id} {...props} row={row} />
              ))}
            </div>
          ))
        )}
      </ScrollArea>
    </section>
  );
}

/** The service's figures of the range; the count is the number of rows shown. */
function summary({ overview, range, t }: TransactionsProps, count: number): string {
  const [spent, moneyIn] = {
    day: [overview.todaySpentVnd, overview.todayInVnd],
    week: [overview.weekSpentVnd, overview.weekInVnd],
    cycle: [overview.cycleSpentVnd, overview.cycleInVnd],
  }[range] as [number, number];
  let name = t("budget.transactions.name.day");
  if (range !== "day") {
    const { from, to } = rangeDates(overview, range);
    // Within one month the artboard writes the month once: "23 – 29/11".
    const start = from.slice(3) === to.slice(3) ? from.slice(0, 2) : from;
    name = t(`budget.transactions.name.${range}`, { from: start, to });
  }
  const key = moneyIn ? "budget.transactions.summary_in" : "budget.transactions.summary";
  return t(count === 1 ? `${key}_one` : key, {
    range: name,
    spent: formatVnd(spent),
    moneyIn: formatVnd(moneyIn),
    count,
  });
}

function Row(props: TransactionsProps & { row: TxRow }) {
  const { row, t } = props;
  const { title, category, chip, ok, amount, incoming } = describe(props, row);
  return (
    <div className="budget-tx">
      <span className="budget-tx-text">
        <span className="budget-tx-title">{title}</span>
        <span className="budget-tx-sub">
          {row.time} · {category}
        </span>
      </span>
      <span className={ok ? "budget-chip-ok" : "budget-chip-late"}>{t(chip)}</span>
      <span className={incoming ? "budget-tx-amount budget-tx-in" : "budget-tx-amount"}>
        {incoming ? "+" : "−"}
        {formatVnd(amount)}
      </span>
    </div>
  );
}

function describe({ overview, t }: TransactionsProps, row: TxRow) {
  if (row.kind === "unknown")
    return {
      title: t("budget.overview.unknown.title"),
      category: t("budget.transactions.type.unknown"),
      chip: "budget.transactions.chip.waiting",
      ok: false,
      amount: row.expense.amountVnd,
      incoming: false,
    };
  const tx = row.transaction;
  const found = overview.categories.find((c) => c.category.id === tx.categoryId)?.category;
  const kind = t(`budget.transactions.type.${tx.transactionType}`);
  const account = overview.bankAccounts.find((a) => a.id === tx.bankAccountId);
  // The memo is untrusted text from a bank email; it is only ever shown as text.
  const memo = tx.memo.trim() || kind;
  let title = found ? t("budget.transactions.tx.withCode", { memo, code: found.shortCode }) : memo;
  if (tx.transactionType === "unknown" && found) title = t("budget.transactions.tx.assigned");
  if (tx.transactionType === "cycle_funding" && tx.fundingCode && account)
    title = t("budget.transactions.tx.funding", {
      account:
        account.kind === "spending" ? t("budget.transactions.tx.spendingAccount") : account.name,
      code: tx.fundingCode,
    });
  // An unknown expense the user has assigned and that has its receipt reads as matched.
  const assigned = tx.transactionType === "unknown" && tx.categoryId && tx.receiptId;
  const result = assigned ? "matched" : tx.reconciliationResult;
  return {
    title,
    category: found?.name ?? kind,
    chip: `budget.transactions.chip.${result}`,
    ok: result === "matched",
    amount: tx.amountVnd,
    incoming: tx.direction === "in",
  };
}
