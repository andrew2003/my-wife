import type { ReactNode } from "react";
import {
  barPercent,
  BUDGET_TABS,
  cycleRange,
  duePenalty,
  localDayMonth,
  todayRows,
  type BudgetTab,
  type Overview,
  type PenaltiesResult,
  type TodayRow,
} from "../lib/budget-overview";
import type { TxRange } from "../lib/budget-transactions";
import { translate, type Locale } from "../lib/i18n";
import { formatVnd } from "../lib/money-input";
import type { Mode } from "../lib/theme";
import { useArt } from "./art-context";
import { BudgetTransactions } from "./budget-transactions-view";
import { Mascot } from "./mascot";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea, Skeleton, Tabs } from "./ui";

const STATE_KEYS = stateKeys("budget.overview");
const SHEET = "/budget/sheet";

export type OverviewStatus = "loading" | "ready" | "empty" | "error";

export interface OverviewViewProps {
  locale: Locale;
  tab: BudgetTab;
  /** Range of the transactions tab. */
  range: TxRange;
  status: OverviewStatus;
  overview: Overview | null;
  penalties: PenaltiesResult;
  /** IANA zone of the user's `calendar.time_zone`; days and times are shown in it. */
  zone: string;
  /** The browser clock of the last load, passed in so the view never reads it. */
  now: Date;
  /** Anomaly whose category buttons are shown. */
  openPickerId: string | null;
  /** Anomaly whose answer is being saved. */
  pendingId: string | null;
  errorKey: string | null;
  /** Content of the tabs other than the overview and the transactions. */
  panels?: Partial<Record<BudgetTab, ReactNode>>;
  mode?: Mode;
  onTab: (tab: BudgetTab) => void;
  /** "View all transactions": the transactions tab on the day. */
  onViewAll: () => void;
  onRange: (range: TxRange) => void;
  onRetry: () => void;
  onRetryPenalties: () => void;
  onTogglePicker: (anomalyId: string) => void;
  onPick: (anomalyId: string, categoryId: string) => void;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;
type Props = OverviewViewProps & { t: Translate };
type ReadyProps = Props & { overview: Overview };

/** Presentational Budget screen of the `Budget` artboard; loading lives in the client wrapper. */
export function BudgetOverviewView(props: OverviewViewProps) {
  const t: Translate = (key, params) => translate(props.locale, key, params);
  const all: Props = { ...props, t };
  return (
    <main className="budget">
      <div className="budget-head">
        <h1 className="budget-title">{t("budget.overview.title")}</h1>
        <a className="budget-primary" href={SHEET}>
          {t("budget.overview.openSheet")}
        </a>
      </div>
      <Tabs
        label={t("budget.overview.tabs.label")}
        value={props.tab}
        onChange={(id) => props.onTab(id as BudgetTab)}
        tabs={BUDGET_TABS.map((id) => ({
          id,
          label: t(`budget.overview.tabs.${id}`),
          content:
            id === "overview" || id === "transactions" ? (
              <Panel {...all} view={id} />
            ) : (
              (props.panels?.[id] ?? null)
            ),
        }))}
      />
    </main>
  );
}

function Panel(props: Props & { view: "overview" | "transactions" }) {
  const { locale, status, overview, t } = props;
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={STATE_KEYS} height="24rem" />;
  if (status === "error")
    return <ScreenState locale={locale} kind="error" keys={STATE_KEYS} onRetry={props.onRetry} />;
  if (status === "empty" || !overview)
    return (
      <div className="budget-empty">
        <ScreenState locale={locale} kind="empty" keys={STATE_KEYS} />
        <a className="budget-primary" href={SHEET}>
          {t("budget.overview.empty.action")}
        </a>
      </div>
    );
  const ready: ReadyProps = { ...props, overview };
  if (props.view === "transactions") return <BudgetTransactions {...ready} />;
  return (
    <div className="budget-panel">
      <div className="budget-tiles">
        <CycleTile {...ready} />
        <WeekTile {...ready} />
        <PenaltyTile {...ready} />
      </div>
      <div className="budget-cards">
        <Categories {...ready} />
        <Today {...ready} />
      </div>
    </div>
  );
}

function CycleTile({ overview, t }: ReadyProps) {
  return (
    <a className="budget-tile budget-hero" href={SHEET}>
      <span className="budget-hero-label">
        {t("budget.overview.cycle.label", {
          ...cycleRange(overview.cycle),
          week: overview.weekIndex,
          weeks: overview.cycle.weeks,
        })}
      </span>
      <span className="budget-hero-total">{formatVnd(overview.cycleTotalVnd)}</span>
      <span className="budget-hero-line">
        {t("budget.overview.cycle.spentLeft", {
          spent: formatVnd(overview.cycleSpentVnd),
          left: formatVnd(overview.cycleRemainingVnd),
        })}
      </span>
    </a>
  );
}

/** The amount without its currency sign, for "270.000 / 3.200.000 ₫". */
const plain = (vnd: number) => formatVnd(vnd).replace(" ₫", "");

export function Bar({ percent, want = false }: { percent: number; want?: boolean }) {
  return (
    <span className="budget-track" aria-hidden="true">
      <span
        className={want ? "budget-fill budget-fill-want" : "budget-fill"}
        style={{ width: `${percent}%` }}
      />
    </span>
  );
}

function WeekTile({ overview, t }: ReadyProps) {
  return (
    <a className="budget-tile budget-box" href={SHEET}>
      <span className="budget-tile-label">{t("budget.overview.week.title")}</span>
      <span className="budget-tile-value">
        {plain(overview.weekSpentVnd)}{" "}
        <span className="budget-tile-of">/ {formatVnd(overview.weekLimitVnd)}</span>
      </span>
      <Bar percent={barPercent(overview.weekSpentVnd, overview.weekLimitVnd)} />
    </a>
  );
}

function PenaltyTile({ penalties, zone, t, onTab, onRetryPenalties }: ReadyProps) {
  const label = <span className="budget-tile-label">{t("budget.overview.penalty.title")}</span>;
  if (penalties.status === "error")
    return (
      <div className="budget-tile budget-box">
        {label}
        <span role="alert" className="budget-note">
          {t("budget.overview.penalty.error")}
        </span>
        <button type="button" className="budget-secondary" onClick={onRetryPenalties}>
          {t("budget.overview.penalty.retry")}
        </button>
      </div>
    );
  if (penalties.status === "loading")
    return (
      <div className="budget-tile budget-box">
        {label}
        <Skeleton label={t("budget.overview.loading")} height="3rem" />
      </div>
    );
  const penalty = duePenalty(penalties.due);
  return (
    <a
      className="budget-tile budget-box"
      href="/budget?tab=penalties"
      onClick={(event) => {
        event.preventDefault();
        onTab("penalties");
      }}
    >
      {label}
      <span className="budget-tile-value">{formatVnd(penalty?.amountVnd ?? 0)}</span>
      {penalty?.dueDate ? (
        <span className="budget-chip-late">
          {t("budget.overview.penalty.chipDue", { date: localDayMonth(penalty.dueDate, zone) })}
        </span>
      ) : null}
    </a>
  );
}

function Categories({ overview, t }: ReadyProps) {
  return (
    <section className="budget-card budget-categories">
      <div className="budget-card-head">
        <h2>{t("budget.overview.categories.title")}</h2>
        <a className="budget-link" href={SHEET}>
          {t("budget.overview.categories.edit")}
        </a>
      </div>
      <ScrollArea
        label={t("budget.overview.categories.list_label")}
        maxHeight="240px"
        className="budget-list-categories"
      >
        {overview.categories.map((c) => {
          const want = c.category.priority === "want";
          return (
            <a key={c.category.id} className="budget-row-category" href={SHEET}>
              <span className="budget-row-head">
                <span className="budget-row-name">{c.category.name}</span>
                <span className={want ? "budget-tag budget-tag-want" : "budget-tag"}>
                  {t(`budget.priority.${c.category.priority}`)}
                </span>
                <span className="budget-code">
                  {t("budget.overview.categories.code", { code: c.category.shortCode })}
                </span>
                <span className="budget-row-amount">
                  {plain(c.cycleSpentVnd)} / {formatVnd(c.category.cycleLimitVnd)}
                </span>
              </span>
              <Bar percent={barPercent(c.cycleSpentVnd, c.category.cycleLimitVnd)} want={want} />
              <span className="budget-row-left">
                {t("budget.overview.categories.left", {
                  amount: formatVnd(c.cycleRemainingVnd),
                })}
              </span>
            </a>
          );
        })}
      </ScrollArea>
      <p className="budget-note">{t("budget.overview.categories.note")}</p>
    </section>
  );
}

function Today(props: ReadyProps) {
  const { overview, zone, now, t, errorKey } = props;
  const rows = todayRows(overview, zone, now);
  return (
    <section className="budget-card budget-today">
      <div className="budget-card-head">
        <h2>{t("budget.overview.today.title")}</h2>
        <button type="button" className="budget-secondary" onClick={props.onViewAll}>
          {t("budget.overview.today.viewAll")}
        </button>
      </div>
      {errorKey ? (
        <p role="alert" className="budget-error">
          {t(errorKey)}
        </p>
      ) : null}
      <ScrollArea
        label={t("budget.overview.today.list_label")}
        maxHeight="230px"
        className="budget-list-today"
      >
        {rows.length === 0 ? (
          <p className="budget-note">{t("budget.overview.today.empty")}</p>
        ) : (
          rows.map((row) =>
            row.kind === "unknown" ? (
              <UnknownRow key={row.id} {...props} row={row} />
            ) : (
              <BookedRow key={row.id} {...props} row={row} />
            ),
          )
        )}
      </ScrollArea>
      <p className="budget-note">
        {t(
          rows.length === 1 ? "budget.overview.today.footer_one" : "budget.overview.today.footer",
          {
            amount: formatVnd(overview.todaySpentVnd),
            count: rows.length,
          },
        )}
      </p>
    </section>
  );
}

const amountOut = (vnd: number) => `−${formatVnd(vnd)}`;

function BookedRow(props: ReadyProps & { row: Extract<TodayRow, { kind: "booked" }> }) {
  const { row, overview, t } = props;
  const tx = row.transaction;
  const category = overview.categories.find((c) => c.category.id === tx.categoryId)?.category;
  const time = t("budget.overview.tx.today", { time: row.time });
  // An unknown expense the user has answered keeps its look and says where it went.
  if (tx.transactionType === "unknown" && category)
    return (
      <div className="budget-tx budget-tx-unknown">
        <Chibi {...props} />
        <span className="budget-tx-text">
          <span className="budget-tx-title">
            {t("budget.overview.unknown.assigned", { category: category.name })}
          </span>
          <span className="budget-tx-sub">
            {time} · {t("budget.overview.unknown.hint", { code: category.shortCode })}
          </span>
        </span>
        <span className="budget-tx-amount">{amountOut(tx.amountVnd)}</span>
      </div>
    );
  const byCode =
    tx.transactionType === "planned_transfer" || tx.transactionType === "coded_unplanned";
  const title = [
    // A foreign card payment may come without a memo.
    tx.memo.trim() || tx.counterparty?.trim(),
    byCode && category ? t("budget.overview.tx.withCode", { code: category.shortCode }) : undefined,
  ];
  const sub = [
    time,
    category?.name,
    t(`budget.overview.tx.reconciliation.${tx.reconciliationResult}`),
  ];
  const join = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  return (
    <div className="budget-tx">
      <span className="budget-tx-text">
        <span className="budget-tx-title">{join(title)}</span>
        <span className="budget-tx-sub">{join(sub)}</span>
      </span>
      <span className="budget-tx-amount">{amountOut(tx.amountVnd)}</span>
    </div>
  );
}

function Chibi({ mode }: Props) {
  const art = useArt();
  return (
    <span className="budget-chibi">
      <Mascot
        artKey="chibi-ask"
        size="small"
        alt=""
        available={art.available}
        {...(mode ? { mode } : {})}
      />
    </span>
  );
}

function UnknownRow(props: ReadyProps & { row: Extract<TodayRow, { kind: "unknown" }> }) {
  const { row, overview, t, openPickerId, pendingId } = props;
  const offered = row.expense.offeredCategoryIds.flatMap((id) => {
    const found = overview.categories.find((c) => c.category.id === id);
    return found ? [found.category] : [];
  });
  const open = openPickerId === row.id && offered.length > 0;
  return (
    <div className="budget-tx budget-tx-unknown">
      <Chibi {...props} />
      <span className="budget-tx-text">
        <span className="budget-tx-title">{t("budget.overview.unknown.title")}</span>
        <span className="budget-tx-sub">
          {t("budget.overview.tx.today", { time: row.time })} ·{" "}
          {t("budget.overview.unknown.question")}
        </span>
      </span>
      <span className="budget-tx-amount">{amountOut(row.expense.amountVnd)}</span>
      {offered.length > 0 ? (
        <button
          type="button"
          className="budget-primary"
          aria-expanded={open}
          onClick={() => props.onTogglePicker(row.id)}
        >
          {t("budget.overview.unknown.choose")}
        </button>
      ) : null}
      {open ? (
        <div
          role="group"
          aria-label={t("budget.overview.unknown.group_label")}
          className="budget-choices"
        >
          {offered.map((category) => (
            <button
              key={category.id}
              type="button"
              className="budget-choice"
              disabled={pendingId !== null}
              onClick={() => props.onPick(row.id, category.id)}
            >
              {category.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
