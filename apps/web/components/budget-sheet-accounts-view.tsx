import {
  BankAccountKindSchema,
  BANKS,
  type BankAccountView,
  type BankMailSetting,
  type FundingAccount,
} from "@my-wife/contracts";
import {
  CATEGORY_CODE_MAX_LENGTH,
  cycleRange,
  totals,
  type CycleKey,
  type SheetData,
} from "../lib/budget-sheet";
import {
  fieldsOf,
  mailState,
  type AccountField,
  type AccountFields,
  type MailState,
} from "../lib/budget-sheet-accounts";
import { qrDataUrl } from "../lib/funding";
import { translate, type Locale } from "../lib/i18n";
import { digitsOnly, formatVnd } from "../lib/money-input";
import { ScrollArea } from "./ui";

const A = "budget.sheet.accounts";
const F = "budget.sheet.transfers";
const KINDS = BankAccountKindSchema.options;
/** The longest account number the accounts routes accept. */
const NUMBER_MAX_LENGTH = 19;

const bankName = (bin: string) => BANKS.find((b) => b.bin === bin)?.name;

/** A field that is written when the user leaves it with another text than the stored one. */
function Field(props: {
  label: string;
  value: string;
  disabled: boolean;
  type?: "email" | "text";
  placeholder?: string;
  numeric?: boolean;
  readOnly?: boolean;
  clean?: (text: string) => string;
  onCommit?: (text: string) => void;
}) {
  const { value, clean } = props;
  /** A masked number cannot be edited digit by digit: typing replaces the whole of it. */
  const masked = props.numeric && value.includes("*");
  return (
    <label className="bsheet-lab">
      {props.label}
      <input
        key={value}
        className="bsheet-in"
        type={props.type ?? "text"}
        inputMode={props.numeric ? "numeric" : undefined}
        autoComplete="off"
        placeholder={props.placeholder}
        disabled={props.disabled}
        readOnly={props.readOnly}
        defaultValue={value}
        onFocus={(e) => {
          if (masked) e.currentTarget.value = "";
        }}
        onInput={(e) => {
          if (clean) e.currentTarget.value = clean(e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const typed = e.currentTarget.value;
          if (masked && typed === "") e.currentTarget.value = value;
          else if (typed !== value) props.onCommit?.(typed);
        }}
      />
    </label>
  );
}

const cleanCode = (text: string) =>
  text
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, CATEGORY_CODE_MAX_LENGTH);
const cleanNumber = (text: string) => digitsOnly(text).slice(0, NUMBER_MAX_LENGTH);

export interface AccountDraftCard {
  key: string;
  fields: AccountFields;
}

export interface AccountsPanelProps {
  locale: Locale;
  sheet: SheetData;
  accounts: BankAccountView[];
  settings: BankMailSetting[];
  address: string;
  /** Funding rows of the viewed cycle, for the memo of each account. */
  memos: FundingAccount[];
  /** Cards added here that budget does not hold yet. */
  drafts: AccountDraftCard[];
  /** Typed values budget does not hold yet, by account id. */
  edits: Record<string, Partial<AccountFields>>;
  openRows: ReadonlySet<string>;
  busy: boolean;
  onToggle: (key: string) => void;
  onField: (key: string, field: AccountField, value: string) => void;
  onDelete: (key: string) => void;
  onTest: (key: string) => void;
  onAdd: () => void;
}

export function AccountsPanel(props: AccountsPanelProps) {
  const { locale, sheet } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);

  const chipText = (state: MailState) => {
    if (state.kind === "waiting") return t("onboarding.mail.test.waiting");
    if (state.kind === "failed") return t("onboarding.mail.test.failed");
    return t(`${A}.mail.state.${state.kind}`);
  };

  const card = (key: string, stored: BankAccountView | undefined, fields: AccountFields) => {
    const open = props.openRows.has(key);
    const row = sheet.accounts.find((a) => a.entityId === key);
    const names = row?.categories.map((c) => c.name).join(", ");
    const bank = fields.bankBin === "" ? t(`${A}.no_bank`) : bankName(fields.bankBin);
    const title = [fields.name || t(`${A}.unnamed`), bank, t(`${A}.kind.${fields.kind}`)]
      .filter(Boolean)
      .join(" · ");
    const state = mailState(
      fields,
      props.settings.find((s) => s.bankAccountId === key),
      stored?.emailNotificationsConfirmed,
    );
    const memo = props.memos.find((m) => m.bankAccountId === key)?.memo ?? "";
    const set = (field: AccountField) => (value: string) => props.onField(key, field, value);
    return (
      <div key={key} id={`bsheet-account-${key}`} className="bsheet-account">
        <div className="bsheet-account-head">
          <span className="bsheet-account-name">
            <span>{title}</span>
            <span className="bsheet-muted bsheet-tiny">{names || t(`${A}.no_categories`)}</span>
          </span>
          <span className="bsheet-account-amount">
            <span className="bsheet-muted bsheet-tiny">{t(`${A}.funded`)}</span>
            <span>{formatVnd(row?.cycleAmountVnd ?? 0)}</span>
          </span>
          <button
            type="button"
            className="bsheet-btn2 bsheet-account-btn"
            aria-pressed={open}
            onClick={() => props.onToggle(key)}
          >
            {t(open ? "budget.sheet.lock" : "budget.sheet.edit")}
          </button>
          <button
            type="button"
            className="bsheet-btn2 bsheet-account-btn bsheet-delete"
            disabled={!open || props.busy}
            onClick={() => props.onDelete(key)}
          >
            {t("budget.sheet.delete")}
          </button>
        </div>
        <div className="bsheet-fields">
          <Field
            label={t(`${A}.field.name`)}
            value={fields.name}
            disabled={!open}
            onCommit={set("name")}
          />
          <Field
            label={t(`${A}.field.code`)}
            value={fields.code}
            disabled={!open}
            clean={cleanCode}
            onCommit={set("code")}
          />
          <label className="bsheet-lab">
            {t(`${A}.field.kind`)}
            <select
              key={fields.kind}
              className="bsheet-in"
              disabled={!open}
              defaultValue={fields.kind}
              onChange={(e) => set("kind")(e.target.value)}
            >
              {KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`${A}.kind.${kind}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="bsheet-lab">
            {t(`${A}.field.bank`)}
            <select
              key={fields.bankBin}
              className="bsheet-in"
              disabled={!open}
              defaultValue={fields.bankBin}
              onChange={(e) => set("bankBin")(e.target.value)}
            >
              <option value="">{t(`${A}.choose_bank`)}</option>
              {BANKS.map((b) => (
                <option key={b.bin} value={b.bin}>
                  {b.name}
                </option>
              ))}
              {fields.bankBin !== "" && !bankName(fields.bankBin) ? (
                <option value={fields.bankBin}>{fields.bankBin}</option>
              ) : null}
            </select>
          </label>
          <Field
            label={t(`${A}.field.number`)}
            value={fields.number || (stored?.accountNumberMasked ?? "")}
            disabled={!open}
            numeric
            clean={cleanNumber}
            onCommit={set("number")}
          />
          <Field
            label={t(`${A}.field.holder`)}
            value={fields.holderName}
            disabled={!open}
            onCommit={(text) => set("holderName")(text.toLocaleUpperCase("vi"))}
          />
        </div>
        <div className="bsheet-mail">
          <div className="bsheet-mail-head">
            <span>{t(`${A}.mail.title`)}</span>
            <span className="bsheet-chipstate" data-ok={state.ok}>
              {chipText(state)}
            </span>
          </div>
          {state.kind === "failed" && state.hint ? (
            <span className="bsheet-muted bsheet-tiny">{t(`${A}.mail.hint.${state.hint}`)}</span>
          ) : null}
          <div className="bsheet-mail-fields">
            <Field
              label={t(`${A}.mail.sender`)}
              placeholder={t(`${A}.mail.sender_example`)}
              type="email"
              value={fields.mailSender}
              disabled={!open}
              onCommit={set("mailSender")}
            />
            <Field
              label={t(`${A}.mail.subject`)}
              placeholder={t(`${A}.mail.subject_example`)}
              value={fields.mailSubjectKeyword}
              disabled={!open}
              onCommit={set("mailSubjectKeyword")}
            />
            <Field
              label={t(`${A}.mail.memo`)}
              placeholder={t(`${A}.mail.memo_example`)}
              value={memo}
              disabled={!open}
              readOnly
            />
          </div>
          <span className="bsheet-muted bsheet-tiny">
            {t(`${A}.mail.forwarding`, { address: props.address })}
          </span>
          {stored && !state.ok && state.kind !== "incomplete" ? (
            <button
              type="button"
              className="bsheet-btn bsheet-start"
              disabled={props.busy}
              onClick={() => props.onTest(key)}
            >
              {t("onboarding.mail.test.action")}
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  const sums = totals(sheet);
  const pill = sums.unassigned
    ? t(`${A}.pill.unassigned`, { count: sums.unassigned })
    : t(`${A}.pill.${sums.accountsSum === sums.totalVnd ? "match" : "mismatch"}`, {
        amount: formatVnd(sums.accountsSum),
        total: formatVnd(sums.totalVnd),
      });

  return (
    <section className="bsheet-card">
      <h2>{t("budget.sheet.tab.accounts")}</h2>
      <span className="bsheet-muted bsheet-small">{t(`${A}.help`)}</span>
      <ScrollArea label={t(`${A}.list_label`)} maxHeight="620px" className="bsheet-accounts">
        {props.accounts.map((a) => card(a.id, a, { ...fieldsOf(a), ...props.edits[a.id] }))}
        {props.drafts.map((d) => card(d.key, undefined, d.fields))}
      </ScrollArea>
      <div className="bsheet-row">
        <button type="button" className="bsheet-btn" disabled={props.busy} onClick={props.onAdd}>
          {t(`${A}.add`)}
        </button>
        <span role="status" className="bsheet-check" data-ok={sums.accountsOk}>
          {pill}
        </span>
      </div>
    </section>
  );
}

export interface TransfersPanelProps {
  locale: Locale;
  sheet: SheetData;
  cycle: CycleKey;
  accounts: BankAccountView[];
  rows: FundingAccount[];
  /** Accounts whose QR code the user hid. */
  hidden: ReadonlySet<string>;
  onToggleQr: (accountId: string) => void;
}

export function TransfersPanel(props: TransfersPanelProps) {
  const { locale, sheet } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const unsigned = sheet.cycle.state === "draft" && !sheet.cycle.signedAt;
  const rows = props.rows.filter((r) => r.requiredVnd > 0);
  const allFunded = rows.every((r) => r.funded);
  const pill = unsigned ? "unsigned" : allFunded ? "funded" : "waiting";

  return (
    <section className="bsheet-card">
      <h2>{t(`${F}.title`, { dates: cycleRange(sheet.cycle.firstDay, sheet.cycle.weeks) })}</h2>
      <span className="bsheet-muted bsheet-small">{t(`${F}.help`)}</span>
      {rows.length > 0 ? (
        <ScrollArea label={t(`${F}.list_label`)} maxHeight="420px" className="bsheet-transfers">
          {rows.map((row) => {
            const account = props.accounts.find((a) => a.id === row.bankAccountId);
            const bank = account ? bankName(account.bankBin) : undefined;
            const number = account?.accountNumberMasked || t(`${F}.no_number`);
            const amount = formatVnd(row.requiredVnd);
            // An unsigned list is not final: no QR code and no button (Q-CA).
            const qr = unsigned ? undefined : row.qrPayload;
            const shown = !props.hidden.has(row.bankAccountId);
            const state = row.funded ? "funded" : unsigned ? "unsigned" : "waiting";
            return (
              <div key={row.bankAccountId} className="bsheet-transfer">
                {qr && shown ? (
                  <img
                    className="bsheet-qr"
                    width={168}
                    height={168}
                    src={qrDataUrl(qr)}
                    alt={t(`${F}.qr_alt`, {
                      amount,
                      bank: bank ?? (account?.bankBin || t(`${F}.no_bank`)),
                      number,
                      code: row.memo,
                    })}
                  />
                ) : null}
                <span className="bsheet-transfer-text">
                  <span className="bsheet-transfer-title">
                    {t(`${F}.into`, { name: row.name })}
                  </span>
                  <span className="bsheet-muted bsheet-tiny">
                    {[bank, t(`${F}.number`, { number }), account && t(`${A}.kind.${account.kind}`)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <span className="bsheet-memo">{t(`${F}.code`, { code: row.memo })}</span>
                </span>
                <span className="bsheet-chipstate" data-ok={state === "funded"}>
                  {t(`${F}.chip.${state}`)}
                </span>
                <span className="bsheet-transfer-amount">{amount}</span>
                {qr ? (
                  <button
                    type="button"
                    className="bsheet-btn2 bsheet-qr-btn"
                    aria-pressed={shown}
                    onClick={() => props.onToggleQr(row.bankAccountId)}
                  >
                    {t(shown ? `${F}.hide_qr` : `${F}.show_qr`)}
                  </button>
                ) : unsigned ? null : (
                  <span className="bsheet-noqr">{t(`${F}.no_qr`)}</span>
                )}
              </div>
            );
          })}
        </ScrollArea>
      ) : null}
      <span role="status" className="bsheet-check bsheet-start" data-ok={pill !== "unsigned"}>
        {t(`${F}.pill.${pill}`)}
      </span>
    </section>
  );
}
