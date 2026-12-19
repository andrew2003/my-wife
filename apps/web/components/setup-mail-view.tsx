import { BANKS, type BankMailSetting } from "@my-wife/contracts";
import type { ReactNode } from "react";
import { translate, type Locale } from "../lib/i18n";
import {
  accountStatus,
  draftFilled,
  draftProblem,
  groupedCode,
  OTHER_BANK,
  testRows,
  type AccountDraft,
  type Alert,
  type DraftField,
  type MailDone,
  type TestRow,
} from "../lib/onboarding-mail";
import { digitsOnly } from "../lib/money-input";

export interface MailAlerts {
  commit?: string;
  /** By tab key. */
  accounts?: Record<string, Alert>;
  forwarding?: string;
  test?: string;
}

export interface SetupMailViewProps {
  locale: Locale;
  email: string;
  done: MailDone;
  drafts: readonly AccountDraft[];
  /** Key of the open tab. */
  current: string;
  settings: readonly BankMailSetting[];
  address: string;
  /** The user says the forwarding address is added in Gmail. */
  forwardingSent: boolean;
  code: string | null;
  alerts: MailAlerts;
  pending: { commit?: boolean; forwarding?: boolean; test?: boolean };
  onCommit: () => void;
  onPick: (key: string) => void;
  onAdd: () => void;
  onChange: (field: DraftField, value: string) => void;
  /** A field was left or a choice made: the moment to save. */
  onFieldDone: () => void;
  onCopy: (value: string) => void;
  onForwardSent: () => void;
  onForwardConfirm: () => void;
  onTest: () => void;
}

/** The order of the account types on the artboard. */
const KINDS = ["spending", "savings", "penalty_savings"] as const;

type Translate = (key: string, params?: Record<string, string | number>) => string;

const busy = (on: boolean | undefined) => ({ disabled: !!on, "aria-busy": on || undefined });

function Task(props: { title: string; done: boolean; children: ReactNode }) {
  return (
    <div className="setup-task" data-done={props.done || undefined}>
      <div className="setup-task-head">
        <span className="setup-connect-ring" aria-hidden="true">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        </span>
        <span className="setup-connect-title">{props.title}</span>
      </div>
      {props.children}
    </div>
  );
}

function ErrorLine({ text }: { text: string | undefined }) {
  return text ? (
    <p className="setup-alert" role="alert">
      {text}
    </p>
  ) : null;
}

function CommitTask({ props, t }: { props: SetupMailViewProps; t: Translate }) {
  const done = props.done.commit;
  // The address is emphasised inside the sentence.
  const [before, after] = t("onboarding.mail.commit.text").split("{email}");
  return (
    <Task title={t("onboarding.mail.commit.title")} done={done}>
      <span className="setup-task-text">
        {before}
        <strong>{props.email}</strong>
        {after}
      </span>
      <button
        type="button"
        className="setup-toggle"
        aria-pressed={done}
        onClick={props.onCommit}
        {...busy(props.pending.commit)}
      >
        {t(done ? "onboarding.mail.commit.done" : "onboarding.mail.commit.press")}
      </button>
      <span className="setup-note">{t("onboarding.mail.commit.consent")}</span>
      <ErrorLine text={props.alerts.commit && t(props.alerts.commit)} />
    </Task>
  );
}

/** The text inputs of a tab, in the order of the artboard. */
const INPUTS = [
  "name",
  "code",
  "number",
  "holder",
  "sender",
  "subject",
] as const satisfies readonly DraftField[];

function AccountsTask({ props, t }: { props: SetupMailViewProps; t: Translate }) {
  const draft = props.drafts.find((d) => d.key === props.current) ?? props.drafts[0];
  if (!draft) return null;
  const other = draft.bank === OTHER_BANK;
  const alert =
    props.alerts.accounts?.[draft.key] ?? (other ? (draftProblem(draft) ?? undefined) : undefined);
  const invalid = (field: DraftField) => (alert?.field === field ? true : undefined);
  // The examples of the nickname and the code differ between the first account and the others.
  const example = draft === props.drafts[0] ? "penalty" : "spending";
  const placeholder = (field: (typeof INPUTS)[number]) => {
    if (field === "number" && draft.maskedNumber) return draft.maskedNumber;
    return t(
      `onboarding.mail.accounts.${field}Placeholder${
        field === "name" || field === "code" ? `.${example}` : ""
      }`,
    );
  };
  const input = (field: "bankName" | (typeof INPUTS)[number]) => (
    <label key={field}>
      {t(`onboarding.mail.accounts.${field}`)}
      <input
        type="text"
        name={field}
        autoComplete="off"
        inputMode={field === "number" ? "numeric" : undefined}
        maxLength={field === "code" ? 4 : field === "number" ? 19 : field === "sender" ? 254 : 100}
        placeholder={
          field === "bankName"
            ? t("onboarding.mail.accounts.bankNamePlaceholder")
            : placeholder(field)
        }
        aria-invalid={invalid(field)}
        value={draft[field]}
        onChange={(e) =>
          props.onChange(field, field === "number" ? digitsOnly(e.target.value) : e.target.value)
        }
        onBlur={props.onFieldDone}
      />
    </label>
  );
  const choose = (field: "bank" | "kind") => (value: string) => {
    props.onChange(field, value);
    props.onFieldDone();
  };
  return (
    <Task title={t("onboarding.mail.accounts.title")} done={props.done.accounts}>
      <span className="setup-note">{t("onboarding.mail.accounts.help")}</span>
      <div role="group" aria-label={t("onboarding.mail.accounts.tabs")} className="setup-tabs">
        {props.drafts.map((d, i) => (
          <button
            key={d.key}
            type="button"
            className="setup-connect-option"
            aria-pressed={d === draft}
            onClick={() => props.onPick(d.key)}
          >
            {t("onboarding.mail.accounts.tab", {
              n: i + 1,
              kind: t(`onboarding.mail.kind.${d.kind}`),
              state: t(`onboarding.mail.accounts.${draftFilled(d) ? "complete" : "missing"}`),
            })}
          </button>
        ))}
        <button type="button" className="setup-add" onClick={props.onAdd}>
          {t("onboarding.mail.accounts.add")}
        </button>
      </div>
      <span role="status" className="setup-status">
        {t(`onboarding.mail.accounts.status.${accountStatus(props.drafts)}`)}
      </span>
      <label className="setup-select">
        {t("onboarding.mail.accounts.bank")}
        <select
          name="bank"
          value={draft.bank}
          aria-invalid={invalid("bank")}
          onChange={(e) => choose("bank")(e.target.value)}
        >
          {BANKS.map((b) => (
            <option key={b.bin} value={b.bin}>
              {b.name}
            </option>
          ))}
          <option value={OTHER_BANK}>{t("onboarding.mail.accounts.otherBank")}</option>
        </select>
      </label>
      <label className="setup-select">
        {t("onboarding.mail.accounts.kind")}
        <select
          name="kind"
          value={draft.kind}
          aria-invalid={invalid("kind")}
          onChange={(e) => choose("kind")(e.target.value)}
        >
          {KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {t(`onboarding.mail.kind.${kind}`)}
            </option>
          ))}
        </select>
      </label>
      <span className="setup-shared">{t("onboarding.mail.accounts.shared")}</span>
      <div className="setup-account-fields">
        {other ? input("bankName") : null}
        {INPUTS.map(input)}
        <label>
          {t("onboarding.mail.accounts.memo")}
          <input
            type="text"
            name="memo"
            readOnly
            placeholder={t("onboarding.mail.accounts.memoPlaceholder")}
            value={draft.fundingCode}
          />
        </label>
      </div>
      <ErrorLine text={alert && t(alert.key)} />
    </Task>
  );
}

function ForwardingTask({ props, t }: { props: SetupMailViewProps; t: Translate }) {
  const done = props.done.forwarding;
  const sent = props.forwardingSent;
  return (
    <Task title={t("onboarding.mail.forward.title")} done={done}>
      <div className="setup-connect-info">
        <span className="setup-connect-info-label">{t("onboarding.mail.forward.address")}</span>
        <span className="setup-connect-info-value">{props.address}</span>
        <button
          type="button"
          className="setup-connect-plain"
          onClick={() => props.onCopy(props.address)}
        >
          {t("onboarding.connect.copy")}
        </button>
      </div>
      <span className="setup-note">{t("onboarding.mail.forward.help")}</span>
      <ol className="setup-gmail">
        {[1, 2, 3, 4, 5].map((n) => (
          <li key={n}>{t(`onboarding.mail.forward.step${n}`)}</li>
        ))}
      </ol>
      {!done && !sent ? (
        <button type="button" className="setup-action" onClick={props.onForwardSent}>
          {t("onboarding.mail.forward.sent")}
        </button>
      ) : null}
      {!done && sent ? (
        <div role="status" className="setup-done-box">
          <span className="setup-connect-stage2-text">
            {props.code === null
              ? t("onboarding.mail.forward.waiting")
              : t("onboarding.mail.forward.code", { code: groupedCode(props.code) })}
          </span>
          {/* Stays when the code has expired, after the user may already have entered it. */}
          <button
            type="button"
            className="setup-action"
            onClick={props.onForwardConfirm}
            {...busy(props.pending.forwarding)}
          >
            {t("onboarding.mail.forward.confirm")}
          </button>
        </div>
      ) : null}
      <ErrorLine text={props.alerts.forwarding && t(props.alerts.forwarding)} />
    </Task>
  );
}

const rowName = (row: TestRow, t: Translate) =>
  `${t(`onboarding.mail.kind.${row.kind}`)} · ${row.bank}`;

function ResultRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="setup-result-row">
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

function TestTask({ props, t }: { props: SetupMailViewProps; t: Translate }) {
  const rows = testRows(props.drafts, props.settings);
  const allRead = rows.length > 0 && rows.every((r) => r.state === "read");
  const ready = props.done.accounts && props.done.forwarding;
  const canStart = rows.some((r) => r.state === "never_tested" || r.state === "failed");
  const states = allRead ? [] : rows.filter((r) => r.state !== "never_tested");
  return (
    <Task title={t("onboarding.mail.test.title")} done={props.done.test}>
      <span className="setup-task-text">{t("onboarding.mail.test.text")}</span>
      {!ready ? (
        <div className="setup-connect-actions">
          <button type="button" className="setup-connect-waiting" disabled aria-disabled="true">
            {t("onboarding.mail.test.action")}
          </button>
          <span className="setup-connect-wait">{t("onboarding.mail.test.note")}</span>
        </div>
      ) : !allRead ? (
        <button
          type="button"
          className="setup-action"
          onClick={props.onTest}
          {...busy(props.pending.test || !canStart)}
        >
          {t("onboarding.mail.test.action")}
        </button>
      ) : null}
      {states.map((row) => (
        <div key={row.key} role="status" className="setup-test-state" data-state={row.state}>
          <span>{rowName(row, t)}</span>
          <span>{t(`onboarding.mail.test.${row.state}`)}</span>
          {row.hint ? (
            <span className="setup-test-hint">{t(`onboarding.mail.test.hint.${row.hint}`)}</span>
          ) : null}
        </div>
      ))}
      {allRead ? (
        <div role="status" className="setup-done-box setup-result">
          <span className="setup-result-title">{t("onboarding.mail.result.title")}</span>
          {rows.map((row) => (
            <ResultRow
              key={row.key}
              label={rowName(row, t)}
              value={
                row.memo
                  ? t("onboarding.mail.result.row", { last4: row.last4, memo: row.memo })
                  : `•••• ${row.last4}`
              }
            />
          ))}
          {rows.every((r) => r.dkim) ? (
            <ResultRow
              label={t("onboarding.mail.result.dkim")}
              value={t("onboarding.mail.result.valid")}
            />
          ) : null}
          <ResultRow
            label={t("onboarding.mail.result.saved")}
            value={t("onboarding.mail.result.savedValue")}
          />
        </div>
      ) : null}
      <ErrorLine text={props.alerts.test && t(props.alerts.test)} />
    </Task>
  );
}

/** Step 4 of the canvas (`Onboarding`): the four tasks of the bank mail. */
export function SetupMailView(props: SetupMailViewProps) {
  const t: Translate = (key, params) => translate(props.locale, key, params);
  return (
    <div className="setup-step setup-mail">
      <h2>{t("onboarding.mail.title")}</h2>
      <p className="setup-intro">{t("onboarding.mail.intro")}</p>
      <CommitTask props={props} t={t} />
      <AccountsTask props={props} t={t} />
      <ForwardingTask props={props} t={t} />
      <TestTask props={props} t={t} />
    </div>
  );
}
