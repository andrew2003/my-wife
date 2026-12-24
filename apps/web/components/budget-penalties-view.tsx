import { REASON_TEXT_MAX, type EvidenceKind } from "@my-wife/contracts";
import { useEffect, useId, useRef, type Ref } from "react";
import {
  answerHint,
  canSendAnswer,
  catalogueRows,
  draftFor,
  faultCard,
  filterCount,
  FAULT_FILTERS,
  overLimitRows,
  penaltyRows,
  renderText,
  kindText,
  ruleLocaleKey,
  rewardModel,
  RULES_SHEET_URL,
  ruleLines,
  tiles,
  weekCloseDay,
  type AnswerDraft,
  type FaultCard,
  type FaultFilter,
  type FaultQuery,
  type PenaltiesData,
  type Text,
} from "../lib/budget-penalties";
import type { ConsentAsk } from "../lib/evidence-consent";
import { translate, type Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

const STATE_KEYS = stateKeys("budget.penalties");
const P = "budget.penalties";

export interface BudgetPenaltiesViewProps {
  locale: Locale;
  status: "loading" | "ready" | "empty" | "error";
  data: PenaltiesData | null;
  query: FaultQuery;
  /** The fault whose form is open. */
  openId: string | null;
  drafts: Record<string, AnswerDraft>;
  /** The fault being sent. */
  busyId: string | null;
  errorKeys: Record<string, string>;
  consentAsk: ConsentAsk | null;
  onConsentAccept: () => void;
  onConsentLater: () => void;
  onRetry: () => void;
  onFilter: (filter: FaultFilter) => void;
  onWeek: (firstDay: string) => void;
  onToggle: (faultId: string) => void;
  onReason: (faultId: string, reason: string) => void;
  onKind: (faultId: string, kind: EvidenceKind | null) => void;
  onFiles: (faultId: string, files: File[]) => void;
  onRemoveFile: (faultId: string, fileId: string) => void;
  onSend: (faultId: string) => void;
}

type T = (key: string, params?: Record<string, string | number>) => string;

/** The Faults and penalties tab of the `Budget` artboard (`BudgetPenalties`). */
export function BudgetPenaltiesView(props: BudgetPenaltiesViewProps) {
  const { locale, status, data } = props;
  const t: T = (key, params) => translate(locale, key, params);
  if (status !== "ready" || !data)
    return (
      <ScreenState
        locale={locale}
        kind={status === "ready" ? "error" : status}
        keys={STATE_KEYS}
        height="24rem"
        {...(status === "error" ? { onRetry: props.onRetry } : {})}
      />
    );
  const text = (x: Text) => renderText(t, x);
  return (
    <div className="budget-panel budget-pen">
      <Tiles data={data} text={text} t={t} />
      <Steps data={data} t={t} />
      <FaultsCard {...props} data={data} t={t} text={text} />
      <WeeksCard {...props} data={data} t={t} text={text} />
      <OverLimitCard data={data} t={t} text={text} onRetry={props.onRetry} />
      <CatalogueCard data={data} t={t} text={text} onRetry={props.onRetry} />
      <div className="budget-pen-pair">
        <RulesCard data={data} t={t} text={text} onRetry={props.onRetry} />
        <RewardCard data={data} t={t} text={text} onRetry={props.onRetry} />
      </div>
    </div>
  );
}

interface Shared {
  data: PenaltiesData;
  t: T;
  text: (x: Text) => string;
}

/** The muted line of a section whose route failed alone (L-12). */
function SectionRetry({ t, onRetry }: { t: T; onRetry: () => void }) {
  return (
    <p className="budget-note">
      {t(`${P}.section_error`)}{" "}
      <button type="button" className="budget-link" onClick={onRetry}>
        {t(`${P}.retry`)}
      </button>
    </p>
  );
}

function Tiles({ data, text, t }: Shared) {
  const m = tiles(data.summary, data.due, data.weeks, data.zone, data.dueFailed);
  return (
    <div className="budget-pen-tiles">
      <section
        className={`budget-pen-tile ${m.waiting.late ? "budget-pen-late budget-pen-border" : "budget-pen-ok"}`}
      >
        <span className="budget-pen-tile-label">{t(`${P}.tiles.waiting.label`)}</span>
        <span className="budget-pen-tile-value">{m.waiting.count}</span>
        <span className="budget-pen-tile-note">{t(`${P}.tiles.waiting.note`)}</span>
      </section>
      <section className="budget-pen-tile budget-box">
        <span className="budget-pen-tile-label">{t(`${P}.tiles.points.label`)}</span>
        <span className="budget-pen-tile-value">{text(m.points.value)}</span>
        <span className="budget-pen-tile-note">{text(m.points.note)}</span>
      </section>
      <section className="budget-pen-tile budget-pen-late">
        <span className="budget-pen-tile-label">{t(`${P}.tiles.unpaid.label`)}</span>
        {m.unpaid.value === null ? (
          <span className="budget-pen-tile-note">{t(`${P}.section_error`)}</span>
        ) : (
          <span className="budget-pen-tile-value">{m.unpaid.value}</span>
        )}
        <span className="budget-pen-tile-note">{m.unpaid.note ? text(m.unpaid.note) : null}</span>
      </section>
      <section className="budget-pen-tile budget-box">
        <span className="budget-pen-tile-label">{t(`${P}.tiles.fund.label`)}</span>
        {m.fund.value === null ? (
          <span className="budget-pen-tile-note">{t(`${P}.section_error`)}</span>
        ) : (
          <span className="budget-pen-tile-value">{m.fund.value}</span>
        )}
        <span className="budget-pen-tile-note">{t(`${P}.tiles.fund.note`)}</span>
      </section>
    </div>
  );
}

function Steps({ data, t }: Pick<Shared, "data" | "t">) {
  const close = t(weekCloseDay(data.summary).key);
  return (
    <section className="budget-card budget-pen-card">
      <h2>{t(`${P}.steps.title`)}</h2>
      <div className="budget-pen-steps">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className={`budget-pen-step budget-pen-step-${n}`}>
            <span className="budget-pen-step-title">{t(`${P}.steps.${n}.title`)}</span>
            <span className="budget-pen-step-text">{t(`${P}.steps.${n}.text`)}</span>
          </div>
        ))}
      </div>
      <p className="budget-note">{t(`${P}.steps.help`, { weekday: close })}</p>
    </section>
  );
}

function FaultsCard(props: BudgetPenaltiesViewProps & Shared) {
  const { data, t, query } = props;
  const ctx = { zone: data.zone, summary: data.summary, today: data.today };
  return (
    <section className="budget-card budget-pen-card" data-pen-faults="">
      <div className="budget-card-head">
        <h2>{t(`${P}.faults.title`)}</h2>
        <div role="group" aria-label={t(`${P}.filter.label`)} className="budget-pen-filters">
          {FAULT_FILTERS.map((id) => (
            <button
              key={id}
              type="button"
              className="budget-choice"
              aria-pressed={id === query.status}
              onClick={() => props.onFilter(id)}
            >
              {`${t(`${P}.filter.${id}`)} · ${filterCount(data.summary, id)}`}
            </button>
          ))}
        </div>
      </div>
      <ScrollArea label={t(`${P}.faults.list_label`)} maxHeight="520px" className="budget-pen-list">
        {data.faults.length === 0 ? (
          <p className="budget-pen-none">{t(`${P}.faults.empty`)}</p>
        ) : (
          data.faults.map((fault) => (
            <FaultCardView
              key={fault.id}
              {...props}
              card={faultCard(fault, ctx)}
              open={props.openId === fault.id}
            />
          ))
        )}
      </ScrollArea>
    </section>
  );
}

function FaultCardView(
  props: BudgetPenaltiesViewProps & Shared & { card: FaultCard; open: boolean },
) {
  const { card, t, text, open } = props;
  const form = open && card.canAct;
  return (
    <div className="budget-pen-fault" data-awaiting={card.awaiting ? "" : undefined}>
      <div className="budget-pen-fault-head">
        <span className={`budget-pen-state budget-pen-state-${card.status}`}>
          {t(`${P}.state.${card.status}`)}
        </span>
        <span className="budget-pen-type">{t(`${P}.type.${card.type}`)}</span>
        <span className="budget-note">{text(card.week)}</span>
        <span className="budget-pen-points">{text(card.points)}</span>
      </div>
      <span className="budget-pen-fault-title">{text(card.title)}</span>
      <span className="budget-pen-fault-fact">{text(card.fact)}</span>
      <span className="budget-pen-fault-status">{text(card.statusLine)}</span>
      {card.canAct && !form ? (
        <button
          type="button"
          className="budget-primary budget-pen-act"
          aria-expanded={false}
          onClick={() => props.onToggle(card.id)}
        >
          {text(card.action)}
        </button>
      ) : null}
      {form ? <AnswerForm {...props} /> : null}
    </div>
  );
}

function AnswerForm(props: BudgetPenaltiesViewProps & Shared & { card: FaultCard }) {
  const { card, t, data } = props;
  const draft = draftFor(props.drafts, data.faults, card.id);
  const row = data.catalogue?.find((r) => r.faultType === card.type);
  const hint = answerHint(draft, card.status);
  const send = canSendAnswer(draft) && props.busyId === null;
  const error = props.errorKeys[card.id];
  const ask = props.consentAsk?.faultId === card.id ? props.consentAsk : null;
  const asking = ask !== null;
  const panelRef = useRef<HTMLDivElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const declined = useRef(false);
  useEffect(() => {
    if (asking) panelRef.current?.focus();
    else if (declined.current) sendRef.current?.focus();
    declined.current = false;
  }, [asking]);
  const later = () => {
    declined.current = true;
    props.onConsentLater();
  };
  return (
    <div className="budget-pen-form">
      <label className="budget-pen-field">
        {t(`${P}.form.reason`)}
        <input
          type="text"
          value={draft.reason}
          maxLength={REASON_TEXT_MAX}
          placeholder={t(`${P}.form.reason_placeholder`)}
          onChange={(e) => props.onReason(card.id, e.target.value)}
        />
      </label>
      <span className="budget-pen-form-heading">
        {t(
          `${P}.form.${card.status === "under_review" ? "evidence_heading_review" : "evidence_heading"}`,
        )}
      </span>
      {row ? <span className="budget-note">{t(ruleLocaleKey(row.ruleKey))}</span> : null}
      <div role="group" aria-label={t(`${P}.form.kind_label`)} className="budget-pen-kinds">
        {(row?.kinds ?? []).map((kind) => (
          <button
            key={kind}
            type="button"
            className="budget-choice"
            aria-pressed={draft.kind === kind}
            onClick={() => props.onKind(card.id, kind)}
          >
            {renderText(t, kindText(card.type, kind))}
          </button>
        ))}
        <button
          type="button"
          className="budget-choice"
          aria-pressed={draft.kind === null}
          onClick={() => props.onKind(card.id, null)}
        >
          {t(`${P}.form.kind_none`)}
        </button>
      </div>
      {draft.kind !== null ? (
        <label className="budget-pen-field">
          {t(`${P}.form.file_label`, { mb: data.maxFileMb })}
          <input
            type="file"
            multiple
            accept="image/jpeg,image/png,application/pdf"
            onChange={(e) => {
              props.onFiles(card.id, Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
        </label>
      ) : null}
      {draft.files.map((file) => (
        <div key={file.id} className="budget-pen-file">
          <span className="budget-pen-file-name">{file.name}</span>
          <span className={file.refusalKey ? "budget-pen-chip-late" : "budget-pen-chip-ok"}>
            {t(file.refusalKey ?? `${P}.file.valid`, { mb: data.maxFileMb })}
          </span>
          <button
            type="button"
            className="budget-pen-remove"
            onClick={() => props.onRemoveFile(card.id, file.id)}
          >
            {t(`${P}.form.remove`)}
          </button>
        </div>
      ))}
      <span
        role="status"
        className={hint.ok ? "budget-pen-hint" : "budget-pen-hint budget-pen-hint-off"}
      >
        {renderText(t, hint)}
      </span>
      {error ? (
        <p role="alert" className="budget-error">
          {t(error)}
        </p>
      ) : null}
      {ask ? (
        <ConsentPanel
          ref={panelRef}
          t={t}
          errorKey={ask.errorKey}
          busy={props.busyId !== null}
          onAccept={props.onConsentAccept}
          onLater={later}
        />
      ) : (
        <div className="budget-pen-form-actions">
          {send ? (
            <button
              ref={sendRef}
              type="button"
              className="budget-primary"
              onClick={() => props.onSend(card.id)}
            >
              {t(`${P}.form.send`)}
            </button>
          ) : (
            <button
              type="button"
              className="budget-choice budget-debt-save-off"
              disabled
              aria-disabled="true"
              aria-busy={props.busyId === card.id ? true : undefined}
            >
              {t(`${P}.form.send`)}
            </button>
          )}
          <button
            type="button"
            className="budget-secondary"
            onClick={() => props.onToggle(card.id)}
          >
            {t(`${P}.form.close`)}
          </button>
        </div>
      )}
    </div>
  );
}

/** Asks for the `evidence` consent before the first file leaves the browser. */
function ConsentPanel({
  ref,
  t,
  errorKey,
  busy,
  onAccept,
  onLater,
}: Pick<Shared, "t"> & {
  ref: Ref<HTMLDivElement>;
  errorKey: string | null;
  busy: boolean;
  onAccept: () => void;
  onLater: () => void;
}) {
  const titleId = useId();
  return (
    <div
      ref={ref}
      role="group"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="budget-pen-consent"
    >
      <span id={titleId} className="budget-pen-form-heading">
        {t("privacy.consent.evidence")}
      </span>
      <span className="budget-note">{t("privacy.consent.evidence.help")}</span>
      {errorKey ? (
        <p role="alert" className="budget-error">
          {t(errorKey)}
        </p>
      ) : null}
      <div className="budget-pen-form-actions">
        <button
          type="button"
          className="budget-primary budget-pen-consent-accept"
          disabled={busy}
          onClick={onAccept}
        >
          {t(`${P}.consent.accept`)}
        </button>
        <button type="button" className="budget-secondary" disabled={busy} onClick={onLater}>
          {t(`${P}.consent.later`)}
        </button>
      </div>
    </div>
  );
}

function WeeksCard(props: BudgetPenaltiesViewProps & Shared) {
  const { data, t, text } = props;
  const rows = penaltyRows(data.weeks?.weeks ?? [], data.categoryNames, data.zone);
  return (
    <section className="budget-card budget-pen-card">
      <h2>{t(`${P}.weeks.title`)}</h2>
      <p className="budget-note">{t(`${P}.weeks.help`)}</p>
      {data.weeks ? null : <SectionRetry t={t} onRetry={props.onRetry} />}
      <ScrollArea label={t(`${P}.weeks.list_label`)} maxHeight="320px" className="budget-pen-list">
        {rows.length === 0 && data.weeks ? (
          <p className="budget-note">{t(`${P}.weeks.empty`)}</p>
        ) : null}
        {rows.map((row) => (
          <div key={row.key} className="budget-pen-row">
            <span className="budget-pen-row-text">
              <span className="budget-pen-row-title">{text(row.title)}</span>
              <span className="budget-pen-row-sub">{row.sub.map(text).join(" · ")}</span>
            </span>
            <span className={`budget-pen-chip budget-pen-chip-${row.tone}`}>{text(row.chip)}</span>
            <span className="budget-pen-amount">{row.amount}</span>
            <button
              type="button"
              className="budget-secondary"
              onClick={() => props.onWeek(row.firstDay)}
            >
              {t(`${P}.weeks.view`)}
            </button>
          </div>
        ))}
      </ScrollArea>
    </section>
  );
}

function OverLimitCard({ data, t, text, onRetry }: Shared & { onRetry: () => void }) {
  return (
    <section className="budget-card budget-pen-card">
      <h2>{t(`${P}.over.card_title`)}</h2>
      <p className="budget-note">{t(`${P}.over.help`)}</p>
      {data.overLimit ? null : <SectionRetry t={t} onRetry={onRetry} />}
      <ScrollArea label={t(`${P}.over.list_label`)} maxHeight="240px" className="budget-pen-list">
        {data.overLimit && data.overLimit.length === 0 ? (
          <p className="budget-note">{t(`${P}.over.empty`)}</p>
        ) : null}
        {overLimitRows(data.overLimit ?? []).map((row) => (
          <div key={row.key} className="budget-pen-row">
            <span className="budget-pen-row-text">
              <span className="budget-pen-row-title">{text(row.title)}</span>
              <span className="budget-pen-row-sub">{text(row.sub)}</span>
            </span>
            {row.chip ? (
              <span className={`budget-pen-chip budget-pen-chip-${row.tone}`}>
                {text(row.chip)}
              </span>
            ) : null}
            <span className="budget-pen-amount">{row.amount}</span>
          </div>
        ))}
      </ScrollArea>
    </section>
  );
}

function CatalogueCard({ data, t, text, onRetry }: Shared & { onRetry: () => void }) {
  return (
    <section className="budget-card budget-pen-card">
      <h2>{t(`${P}.catalogue.title`)}</h2>
      <p className="budget-note">{t(`${P}.catalogue.help`)}</p>
      {data.catalogue ? null : <SectionRetry t={t} onRetry={onRetry} />}
      <ScrollArea
        label={t(`${P}.catalogue.list_label`)}
        maxHeight="360px"
        className="budget-pen-list"
      >
        {catalogueRows(data.catalogue ?? []).map((row) => (
          <div key={row.key} className="budget-pen-cat">
            <span className="budget-pen-cat-name">{text(row.name)}</span>
            <span className="budget-pen-cat-col">
              <span className="budget-pen-cat-label">{t(`${P}.catalogue.accepted`)}</span>
              <span>{row.kinds.map(text).join(" · ")}</span>
            </span>
            <span className="budget-pen-cat-col">
              <span className="budget-pen-cat-label">{t(`${P}.catalogue.check`)}</span>
              <span>{text(row.rule)}</span>
            </span>
          </div>
        ))}
      </ScrollArea>
      <div className="budget-pen-outcomes">
        {(["accepted", "partly", "kept"] as const).map((id) => (
          <div key={id} className={`budget-pen-outcome budget-pen-outcome-${id}`}>
            <strong>{t(`${P}.outcome.${id}.title`)}</strong> {t(`${P}.outcome.${id}.text`)}
          </div>
        ))}
      </div>
    </section>
  );
}

function RulesCard({ data, t, text, onRetry }: Shared & { onRetry: () => void }) {
  if (data.contractFailed)
    return (
      <section className="budget-card budget-pen-card budget-pen-rules">
        <h2>{t(`${P}.rules.title`)}</h2>
        <SectionRetry t={t} onRetry={onRetry} />
      </section>
    );
  const rules = ruleLines(
    data.contract,
    data.currentRules,
    data.wantOrder,
    data.categoryNames,
    data.zone,
  );
  return (
    <section className="budget-card budget-pen-card budget-pen-rules">
      <div className="budget-card-head">
        <h2>{t(`${P}.rules.title`)}</h2>
        <span className={`budget-pen-chip budget-pen-chip-${rules.tone}`}>{text(rules.chip)}</span>
      </div>
      {rules.lines.map((line) => (
        <div key={line.label.key} className="budget-pen-rule">
          <span>{text(line.label)}</span>
          <span className="budget-pen-rule-value">{line.value.map(text).join(" · ")}</span>
        </div>
      ))}
      <a className="budget-link" href={RULES_SHEET_URL}>
        {t(`${P}.rules.edit`)}
      </a>
    </section>
  );
}

function RewardCard({ data, t, text, onRetry }: Shared & { onRetry: () => void }) {
  if (!data.rewards)
    return (
      <section className="budget-pen-reward">
        <h2>{t(`${P}.reward.title`)}</h2>
        <SectionRetry t={t} onRetry={onRetry} />
      </section>
    );
  const reward = rewardModel(data.rewards, data.categoryNames, data.zone);
  return (
    <section className="budget-pen-reward">
      <h2>{t(`${P}.reward.title`)}</h2>
      <span className="budget-pen-reward-text">{text(reward.sentence)}</span>
      <div className="budget-pen-bar">
        <div className="budget-pen-bar-fill" style={{ width: `${reward.percent}%` }} />
      </div>
      {reward.unlocked.map((row) => (
        <div key={row.key} className="budget-pen-reward-row">
          <span>{text(row.text)}</span>
          <strong className="budget-pen-reward-amount">{row.amount}</strong>
        </div>
      ))}
    </section>
  );
}
