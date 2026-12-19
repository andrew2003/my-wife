import type { PenaltyPreview, RuleTermsView, UpdateRuleTermRequest } from "@my-wife/contracts";
import type { ReactNode } from "react";
import { sheetPageUrl, type CategoryLine, type CycleKey } from "../lib/budget-sheet";
import {
  previewMessages,
  wantRows,
  type RuleChange,
  type SignRefusal,
  type UnlockKind,
} from "../lib/budget-sheet-rules";
import { translate, type Locale } from "../lib/i18n";
import { digitsOnly } from "../lib/money-input";
import { TextField } from "./budget-sheet-view";

const P = "budget.sheet";
const R = "budget.sheet.rules";
const S = "budget.sheet.sign";

const HOW_LINES = [1, 2, 3, 4, 5, 6] as const;
const UNLOCK_KINDS: readonly UnlockKind[] = ["goal", "maturity_date"];

/** The four single-value terms, in the order of the artboard. */
const FIELDS = [
  { term: "weeklyCapVnd", key: "cap" },
  { term: "withdrawalExtraPercent", key: "extra" },
  { term: "cleanStreakDays", key: "streak" },
  { term: "rewardAmountVnd", key: "reward" },
] as const;

export interface RulesPanelProps {
  locale: Locale;
  cycle: CycleKey;
  view: RuleTermsView;
  /** Categories of the viewed cycle, for the deduction order. */
  categories: CategoryLine[];
  /** "Edit" was pressed on the next cycle. */
  open: boolean;
  busy: boolean;
  /** The unlock mode picked but not saved yet (L-16 b). */
  unlockMode: UnlockKind | null;
  /** Bumped after a field was written, so the field shows the stored value again. */
  revisions: Record<string, number>;
  fieldError: { field: string; key: string } | null;
  points: number;
  /** Undefined while it is calculated, null when it cannot be. */
  preview: PenaltyPreview | null | undefined;
  onToggle: () => void;
  onEditNext: () => void;
  onChange: (field: string, change: RuleChange) => void;
  onUnlockMode: (kind: UnlockKind) => void;
  onPoints: (points: number) => void;
  onRetryPreview: () => void;
}

export function RulesPanel(props: RulesPanelProps) {
  const { locale, view, cycle, categories, busy } = props;
  const { terms, signed } = view;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const next = cycle === "next";
  const locked = !next || signed || !props.open;
  const revision = (field: string) => props.revisions[field] ?? 0;
  const term = (field: string, request: UpdateRuleTermRequest) =>
    props.onChange(field, { kind: "term", request });

  const error = (field: string) =>
    props.fieldError?.field === field ? (
      <span role="alert" className="bsheet-field-error">
        {t(props.fieldError.key)}
      </span>
    ) : null;

  const status = !next
    ? signed
      ? t(`${P}.locked_status`)
      : null
    : t(`${R}.status.${signed ? "signed" : props.open ? "open" : "locked"}`);

  const mode = props.unlockMode ?? terms.unlock?.kind ?? "goal";
  const stored = terms.unlock?.kind === mode ? terms.unlock : null;
  const unlockValue = !stored
    ? ""
    : stored.kind === "goal"
      ? String(stored.amountVnd)
      : stored.date;

  const wants = wantRows(terms, categories, signed || !next);
  const categoryName = categories.find((c) => c.id === props.preview?.firstCategoryId)?.name;

  let result: ReactNode = null;
  if (props.preview === null) {
    result = (
      <>
        {t(`${R}.try_error`)}{" "}
        <button type="button" className="bsheet-btn2 bsheet-inline" onClick={props.onRetryPreview}>
          {t(`${P}.retry`)}
        </button>
      </>
    );
  } else if (props.preview) {
    result = previewMessages(props.preview, props.points, terms.weeklyCapVnd, categoryName ?? null)
      .map((m) => t(m.key, m.params))
      .join("");
  }

  return (
    <section className="bsheet-card">
      <div className="bsheet-card-head">
        <h2>{t(`${P}.tab.rules`)}</h2>
        <span className="bsheet-locked">
          {status ? (
            <span className={next && !signed ? "bsheet-muted" : undefined}>{status}</span>
          ) : null}
          {next && !signed ? (
            <button
              type="button"
              className="bsheet-btn2 bsheet-account-btn"
              aria-pressed={props.open}
              onClick={props.onToggle}
            >
              {t(props.open ? `${P}.lock` : `${P}.edit`)}
            </button>
          ) : null}
          {!next ? (
            <button type="button" className="bsheet-btn" onClick={props.onEditNext}>
              {t(`${P}.edit_next`)}
            </button>
          ) : null}
        </span>
      </div>

      <div className="bsheet-how">
        <h3>{t(`${R}.how.title`)}</h3>
        <ol>
          {HOW_LINES.map((n) => (
            <li key={n}>{t(`${R}.how.${n}`)}</li>
          ))}
        </ol>
      </div>

      <h3>{t(`${R}.tiers`)}</h3>
      <div className="bsheet-tiers">
        {terms.tiers.map((tier, index) => (
          <div key={index} className="bsheet-tier">
            {(["points", "amountVnd"] as const).map((key) => {
              const field = `tier-${index}-${key}`;
              return (
                <label key={key} className="bsheet-lab">
                  {t(`${R}.tier.${key === "points" ? "points" : "amount"}`)}
                  <TextField
                    value={String(tier[key])}
                    revision={revision(field)}
                    numeric
                    clean={digitsOnly}
                    disabled={locked}
                    onCommit={(text) =>
                      props.onChange(field, { kind: "tier", index, key, value: Number(text) })
                    }
                  />
                  {error(field)}
                </label>
              );
            })}
          </div>
        ))}
      </div>

      <div className="bsheet-rulefields">
        {FIELDS.map(({ term: name, key }) => (
          <label key={name} className="bsheet-rulefield">
            <span className="bsheet-rulefield-text">
              {t(`${R}.field.${key}`)}
              <span className="bsheet-muted bsheet-hint">{t(`${R}.hint.${key}`)}</span>
              {error(name)}
            </span>
            <TextField
              value={String(terms[name])}
              revision={revision(name)}
              numeric
              clean={digitsOnly}
              disabled={locked}
              onCommit={(text) => term(name, { term: name, value: Number(text) })}
            />
          </label>
        ))}
      </div>

      <h3>{t(`${R}.unlock.title`)}</h3>
      <span className="bsheet-muted bsheet-small">{t(`${R}.unlock.help`)}</span>
      <div className="bsheet-unlock">
        <div role="group" aria-label={t(`${R}.unlock.group`)} className="bsheet-unlock-modes">
          {UNLOCK_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className="bsheet-chip"
              aria-pressed={kind === mode}
              disabled={locked}
              onClick={() => props.onUnlockMode(kind)}
            >
              {t(`${R}.unlock.mode.${kind}`)}
            </button>
          ))}
        </div>
        <label className="bsheet-lab bsheet-unlock-field">
          {t(`${R}.unlock.field.${mode}`)}
          <TextField
            key={mode}
            type={mode === "goal" ? "text" : "date"}
            value={unlockValue}
            revision={revision("unlock")}
            numeric={mode === "goal"}
            {...(mode === "goal" ? { clean: digitsOnly } : {})}
            disabled={locked}
            onCommit={(text) => {
              if (text === "") return;
              term("unlock", {
                term: "unlock",
                value:
                  mode === "goal"
                    ? { kind: mode, amountVnd: Number(text) }
                    : { kind: mode, date: text },
              });
            }}
          />
          {error("unlock")}
        </label>
      </div>

      <h3>{t(`${R}.order.title`)}</h3>
      <span className="bsheet-muted bsheet-small">{t(`${R}.order.help`)}</span>
      <div className="bsheet-order">
        {wants.map((want, index) => (
          <div key={want.id} className="bsheet-want">
            <span className="bsheet-want-no">{index + 1}</span>
            <span className="bsheet-want-name">{want.name}</span>
            {([-1, 1] as const).map((delta) => (
              <button
                key={delta}
                type="button"
                className="bsheet-move"
                aria-label={t(`${R}.order.${delta < 0 ? "up" : "down"}`)}
                disabled={locked || busy || !wants[index + delta]}
                onClick={() => props.onChange("deductionOrder", { kind: "move", index, delta })}
              >
                {delta < 0 ? "↑" : "↓"}
              </button>
            ))}
          </div>
        ))}
        {error("deductionOrder")}
      </div>

      <div className="bsheet-gold bsheet-try">
        <label className="bsheet-lab bsheet-try-field">
          {t(`${R}.try_label`)}
          <input
            className="bsheet-in"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={props.points}
            onChange={(e) => {
              const points = Number(digitsOnly(e.target.value));
              if (Number.isSafeInteger(points)) props.onPoints(points);
            }}
          />
        </label>
        <span role="status" className="bsheet-try-text">
          {result}
        </span>
      </div>
    </section>
  );
}

export interface SignBoxProps {
  locale: Locale;
  /** The next cycle carries a signature. */
  signed: boolean;
  /** Number of lines in the checks box; null while they cannot be read. */
  problems: number | null;
  busy: boolean;
  refusal: SignRefusal | null;
  /** Accounts of the next cycle, to name the unconfirmed ones. */
  accounts: { id: string; name: string }[];
  onSign: () => void;
  onAccount: (accountId: string) => void;
}

/** The gold box under every tab of the next cycle. */
export function SignBox(props: SignBoxProps) {
  const { locale, signed, problems, refusal } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const ready = !signed && problems === 0;
  const note = signed
    ? t(`${S}.note.signed`)
    : problems === null
      ? null
      : problems === 0
        ? t(`${S}.note.ready`)
        : t(`${S}.note.blocked`, { count: problems });

  return (
    <section className="bsheet-sign">
      <span className="bsheet-sign-text">
        <h2>{t(`${S}.title`)}</h2>
        {note ? <span className="bsheet-sign-note">{note}</span> : null}
        {refusal && !signed ? (
          <span role="alert" className="bsheet-sign-refusal">
            {t(
              `${S}.error.${refusal.status === "unconfirmed" ? "account_unconfirmed" : refusal.status}`,
            )}
            {refusal.status === "unconfirmed"
              ? refusal.accountIds.map((accountId) => (
                  <a
                    key={accountId}
                    href={sheetPageUrl("accounts", "next")}
                    onClick={(e) => {
                      e.preventDefault();
                      props.onAccount(accountId);
                    }}
                  >
                    {props.accounts.find((a) => a.id === accountId)?.name ?? t(`${P}.tab.accounts`)}
                  </a>
                ))
              : null}
          </span>
        ) : null}
      </span>
      {ready ? (
        <button type="button" className="bsheet-btn" disabled={props.busy} onClick={props.onSign}>
          {t(`${S}.button`)}
        </button>
      ) : (
        <button type="button" className="bsheet-sign-off" disabled aria-disabled="true">
          {t(`${S}.button`)}
        </button>
      )}
    </section>
  );
}
