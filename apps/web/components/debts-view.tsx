import type { Debt } from "@my-wife/contracts";
import { remainingVnd, isOpenDebt, canSaveDebt } from "../lib/debts";
import { translate, type Locale } from "../lib/i18n";
import { localDayMonth } from "../lib/budget-overview";
import { formatVnd } from "../lib/money-input";
import { ScreenState, stateKeys } from "./screen-state";
import { Input, MoneyInput, ScrollArea } from "./ui";

const STATE_KEYS = stateKeys("budget.debts");

export interface DebtsViewProps {
  locale: Locale;
  status: "loading" | "ready" | "error";
  debts: Debt[];
  timeZone: string;
  formOpen: boolean;
  kind: Debt["kind"];
  person: string;
  /** Digits only. */
  amount: string;
  /** `YYYY-MM-DD` or empty. */
  dueDay: string;
  /** `"save"` while the form saves, or the id of the debt being closed. */
  busyId: string | null;
  formErrorKey: string | null;
  rowError: { id: string; key: string } | null;
  onRetry: () => void;
  onToggleForm: () => void;
  onKind: (kind: Debt["kind"]) => void;
  onPerson: (person: string) => void;
  onAmount: (digits: string) => void;
  onDueDay: (day: string) => void;
  onSave: () => void;
  onClose: (debt: Debt) => void;
}

const KINDS: readonly Debt["kind"][] = ["receivable", "payable"];

/** The Debts tab of the `Budget` artboard: one card, the add form, the bounded list. */
export function DebtsView(props: DebtsViewProps) {
  const { locale, status } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={STATE_KEYS} height="16rem" />;
  if (status === "error")
    return <ScreenState locale={locale} kind="error" keys={STATE_KEYS} onRetry={props.onRetry} />;

  const saving = props.busyId === "save";
  const canSave = canSaveDebt(props.person, props.amount);
  return (
    <section className="budget-card budget-debts">
      <div className="budget-card-head">
        <h2>{t("budget.debts.title")}</h2>
        <button
          type="button"
          className="budget-secondary"
          aria-expanded={props.formOpen}
          onClick={props.onToggleForm}
        >
          {props.formOpen ? t("budget.debts.close_form") : t("budget.debts.add")}
        </button>
      </div>
      {props.formOpen ? (
        <form
          className="budget-debt-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave && !saving) props.onSave();
          }}
        >
          <div role="group" aria-label={t("budget.debts.type_label")} className="budget-choices">
            {KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                className="budget-choice"
                onClick={() => props.onKind(kind)}
                aria-pressed={props.kind === kind}
              >
                {t(`budget.debts.type.${kind}`)}
              </button>
            ))}
          </div>
          <div className="budget-debt-fields">
            <Input
              id="debt-person"
              label={t("budget.debts.person")}
              placeholder={t("budget.debts.person_placeholder")}
              value={props.person}
              onChange={(e) => props.onPerson(e.target.value)}
              autoComplete="off"
            />
            <MoneyInput
              id="debt-amount"
              label={t("budget.debts.amount")}
              placeholder={t("budget.debts.amount_placeholder")}
              value={props.amount}
              onValueChange={props.onAmount}
            />
            <Input
              id="debt-due"
              type="date"
              label={t("budget.debts.due")}
              value={props.dueDay}
              onChange={(e) => props.onDueDay(e.target.value)}
            />
          </div>
          {props.formErrorKey ? (
            <p role="alert" className="budget-error">
              {t(props.formErrorKey)}
            </p>
          ) : null}
          <button
            type="submit"
            className={canSave ? "budget-primary" : "budget-secondary budget-debt-save-off"}
            disabled={!canSave || saving}
            aria-busy={saving ? true : undefined}
          >
            {t("budget.debts.save")}
          </button>
        </form>
      ) : null}
      <ScrollArea
        label={t("budget.debts.list_label")}
        maxHeight="320px"
        className="budget-list-debts"
      >
        {props.debts.length === 0 ? (
          <p className="budget-note">{t("budget.debts.empty")}</p>
        ) : (
          props.debts.map((debt) => <DebtRow key={debt.id} debt={debt} {...props} t={t} />)
        )}
      </ScrollArea>
      <p className="budget-note">{t("budget.debts.help")}</p>
    </section>
  );
}

function DebtRow(
  props: DebtsViewProps & { debt: Debt; t: (key: string, p?: Record<string, string>) => string },
) {
  const { debt, t, timeZone } = props;
  const receivable = debt.kind === "receivable";
  const open = isOpenDebt(debt);
  const subParts = [
    debt.settledVnd > 0
      ? t("budget.debts.paid_back", { amount: formatVnd(debt.settledVnd) })
      : undefined,
    debt.dueAt
      ? t("budget.debts.due_on", { date: localDayMonth(debt.dueAt, timeZone) })
      : t("budget.debts.no_due"),
  ];
  const busy = props.busyId === debt.id;
  const error = props.rowError?.id === debt.id ? props.rowError.key : null;
  return (
    <div className="budget-tx budget-debt-row">
      <span className={receivable ? "budget-chip-ok" : "budget-chip-late"}>
        {t(`budget.debts.kind.${debt.kind}`)}
      </span>
      <span className="budget-tx-text">
        <span className="budget-tx-title">
          {t(`budget.debts.title.${debt.kind}`, {
            person: debt.person,
            amount: formatVnd(debt.amountVnd),
          })}
        </span>
        <span className="budget-tx-sub">{subParts.filter(Boolean).join(" · ")}</span>
      </span>
      <span className="budget-debt-state">{t(`budget.debts.state.${debt.state}`)}</span>
      <span className="budget-tx-amount budget-debt-left">
        {open ? t("budget.debts.left", { amount: formatVnd(remainingVnd(debt)) }) : formatVnd(0)}
      </span>
      {open ? (
        <button
          type="button"
          className="budget-secondary"
          disabled={props.busyId !== null}
          aria-busy={busy ? true : undefined}
          onClick={() => props.onClose(debt)}
        >
          {t(receivable ? "budget.debts.write_off" : "budget.debts.mark_paid")}
        </button>
      ) : null}
      {error ? (
        <p role="alert" className="budget-error budget-debt-error">
          {t(error)}
        </p>
      ) : null}
    </div>
  );
}
