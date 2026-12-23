import type { RowAction, Text, UnusualRow } from "../lib/budget-unusual";
import { translate, type Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

const P = "budget.unusual";
const STATE_KEYS = stateKeys(P);

/**
 * A refusal can appear below the fold of the scroll list. One function for every render, so React
 * calls it only when the message appears.
 */
const reveal = (message: HTMLElement | null) => {
  message?.scrollIntoView({ block: "nearest" });
};

export interface BudgetUnusualViewProps {
  locale: Locale;
  status: "loading" | "ready" | "empty" | "error";
  rows: UnusualRow[];
  /** Rows answered in this visit, kept in the ok look until the tab is read again (Q-AT 2). */
  handled: Record<string, Text>;
  /** The row being answered. */
  busyId: string | null;
  errorKeys: Record<string, string>;
  onRetry: () => void;
  onRun: (row: UnusualRow, action: RowAction) => void;
}

/** The Unusual transactions tab of the `Budget` artboard. */
export function BudgetUnusualView(props: BudgetUnusualViewProps) {
  const { locale, status, rows, handled } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const text = (x: Text) => t(x.key, x.params);
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={STATE_KEYS} height="16rem" />;
  if (status === "error")
    return <ScreenState locale={locale} kind="error" keys={STATE_KEYS} onRetry={props.onRetry} />;
  return (
    <section className="budget-card budget-unusual">
      <h2>{t(`${P}.title`)}</h2>
      <p className="budget-unusual-intro">{t(`${P}.intro`)}</p>
      <ScrollArea label={t(`${P}.list_label`)} maxHeight="320px" className="budget-list-unusual">
        {status === "empty" || rows.length === 0 ? (
          <p className="budget-note">{t(`${P}.empty`)}</p>
        ) : (
          rows.map((row) => {
            const done = handled[row.id];
            const error = props.errorKeys[row.id];
            return (
              <div
                key={row.id}
                className="budget-unusual-row"
                data-handled={done ? "true" : "false"}
              >
                <span className="budget-unusual-text">
                  <span className="budget-unusual-kind">
                    {done ? t(`${P}.kind.handled`) : t(row.kindKey)}
                  </span>
                  <span className="budget-unusual-title">{text(row.title)}</span>
                  {done ? (
                    <span className="budget-unusual-sub">{text(done)}</span>
                  ) : row.sub ? (
                    <span className="budget-unusual-sub">{text(row.sub)}</span>
                  ) : null}
                </span>
                {row.amount ? <span className="budget-unusual-amount">{row.amount}</span> : null}
                {done
                  ? null
                  : row.actions.map((action) => (
                      <button
                        key={action.id}
                        type="button"
                        className={action.primary ? "budget-primary" : "budget-choice"}
                        disabled={props.busyId !== null}
                        onClick={() => props.onRun(row, action)}
                      >
                        {text(action.label)}
                      </button>
                    ))}
                {error && !done ? (
                  <p ref={reveal} role="alert" className="budget-error budget-unusual-error">
                    {t(error)}
                  </p>
                ) : null}
              </div>
            );
          })
        )}
      </ScrollArea>
    </section>
  );
}
