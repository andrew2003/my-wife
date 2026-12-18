import {
  HISTORY_MODES,
  leftOverVnd,
  type HistoryMode,
  type HistoryRow,
} from "../lib/budget-history";
import { barPercent } from "../lib/budget-overview";
import { translate, type Locale } from "../lib/i18n";
import { formatVnd } from "../lib/money-input";
import type { SheetsLink } from "../lib/timetable";
import { Bar } from "./budget-overview-view";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

const STATE_KEYS = stateKeys("budget.history");

export interface BudgetHistoryViewProps {
  locale: Locale;
  status: "loading" | "ready" | "empty" | "error";
  mode: HistoryMode;
  rows: HistoryRow[];
  /** Spreadsheet address of each exported period, by row key. */
  exports: Record<string, string>;
  link: SheetsLink;
  /** Keys of the rows whose details are open. */
  openKeys: string[];
  /** Row key, or `"all"`, while an export is running. */
  busyKey: string | null;
  errorKey: string | null;
  onMode: (mode: HistoryMode) => void;
  onRetry: () => void;
  onToggle: (key: string) => void;
  onExport: (row: HistoryRow) => void;
  onExportAll: () => void;
}

/** A number with thousands dots and no currency mark: the spent part of "400.000 / 800.000 ₫". */
const plain = (amount: number) => formatVnd(amount).replace(/ ₫$/, "");

/** The History tab of the `Budget` artboard: one card, a mode switch, the bounded period list. */
export function BudgetHistoryView(props: BudgetHistoryViewProps) {
  const { locale, status } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  if (status !== "ready")
    return (
      <ScreenState
        locale={locale}
        kind={status}
        keys={STATE_KEYS}
        height="16rem"
        {...(status === "error" ? { onRetry: props.onRetry } : {})}
      />
    );

  const unlinked = props.link === "not_linked";
  const allExported = props.rows.length > 0 && props.rows.every((row) => props.exports[row.key]);
  const busy = props.busyKey !== null;
  return (
    <section className="budget-card budget-history">
      <div className="budget-card-head">
        <h2>{t("budget.history.title")}</h2>
        <div className="budget-history-actions">
          <div role="group" aria-label={t("budget.history.mode.label")} className="budget-range">
            {HISTORY_MODES.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === props.mode}
                onClick={() => props.onMode(id)}
              >
                {t(`budget.history.mode.${id}`)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="budget-primary"
            disabled={allExported || unlinked || busy}
            data-done={allExported ? "" : undefined}
            aria-busy={props.busyKey === "all" ? true : undefined}
            onClick={props.onExportAll}
          >
            {t(allExported ? "budget.history.all_exported" : "budget.history.export_all")}
          </button>
        </div>
      </div>
      <p className="budget-note">{t("budget.history.help")}</p>
      {unlinked ? (
        <p className="budget-note">
          {t("budget.history.not_linked")}{" "}
          <a className="budget-history-link" href="/schedule/calendar">
            {t("budget.history.not_linked_link")}
          </a>
        </p>
      ) : null}
      {props.errorKey ? (
        <p role="alert" className="budget-error">
          {t(props.errorKey)}
        </p>
      ) : null}
      <ScrollArea
        label={t("budget.history.list_label")}
        maxHeight="420px"
        className="budget-list-history"
      >
        {props.rows.map((row) => (
          <HistoryRowView
            key={row.key}
            row={row}
            {...props}
            t={t}
            unlinked={unlinked}
            busy={busy}
          />
        ))}
      </ScrollArea>
    </section>
  );
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

function HistoryRowView(
  props: BudgetHistoryViewProps & {
    row: HistoryRow;
    t: Translate;
    unlinked: boolean;
    busy: boolean;
  },
) {
  const { row, t } = props;
  const open = props.openKeys.includes(row.key);
  const url = props.exports[row.key];
  const left = leftOverVnd(row);
  const figures: [string, string, string?][] = [
    [t("budget.history.figure.budget"), formatVnd(row.plannedVnd)],
    [t("budget.history.figure.spent"), formatVnd(row.spentVnd)],
    [
      t("budget.history.figure.left"),
      left < 0 ? `−${formatVnd(-left)}` : formatVnd(left),
      left < 0 ? "budget-history-left-late" : "budget-history-left",
    ],
    [t("budget.history.figure.penalties"), formatVnd(row.penaltyVnd)],
  ];
  return (
    <div className="budget-history-row">
      <div className="budget-history-line">
        <span className="budget-history-text">
          <span className="budget-history-name">{t(row.titleKey, row.titleParams)}</span>
          <span className="budget-history-sub">{t(row.subKey, row.subParams)}</span>
        </span>
        {figures.map(([label, value, tone]) => (
          <span key={label} className="budget-history-figure">
            <span className="budget-history-label">{label}</span>
            <span className={tone ? `budget-history-value ${tone}` : "budget-history-value"}>
              {value}
            </span>
          </span>
        ))}
        <button
          type="button"
          className="budget-secondary"
          aria-expanded={open}
          onClick={() => props.onToggle(row.key)}
        >
          {t(open ? "budget.history.hide_details" : "budget.history.view_details")}
        </button>
        {url ? (
          <a className="budget-history-exported" href={url} target="_blank" rel="noreferrer">
            {t("budget.history.exported")}
          </a>
        ) : (
          <button
            type="button"
            className="budget-secondary"
            disabled={props.unlinked || props.busy}
            aria-busy={props.busyKey === row.key ? true : undefined}
            onClick={() => props.onExport(row)}
          >
            {t("budget.history.export")}
          </button>
        )}
      </div>
      {open ? (
        <div className="budget-history-tiles">
          {row.categories.map((c) => (
            <div key={c.categoryId} className="budget-history-tile">
              <div className="budget-history-tile-head">
                <span className="budget-history-tile-name">{c.name}</span>
                <span>{`${plain(c.spentVnd)} / ${formatVnd(c.limitVnd)}`}</span>
              </div>
              <Bar percent={barPercent(c.spentVnd, c.limitVnd)} want={c.priority === "want"} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
