import { ExpressionKeySchema, type ExpressionState } from "@my-wife/contracts";
import type { ReactNode } from "react";
import {
  EXPRESSION_SETS,
  EXPRESSION_STATES,
  expressionArtKey,
  type ExpressionKey,
  type ExpressionSet,
} from "../lib/expressions";
import { translate, type Locale } from "../lib/i18n";
import { PERSONA_KEYS, type PersonaField } from "../lib/persona";
import {
  LOOK_STRICTNESS_NAMES,
  PERSONA_TERM_MAX_LENGTH,
  PERSONA_TERMS_MAX,
  SETTINGS_SECTIONS,
  type LookCard,
  type LookSettings,
  type SettingsSection,
} from "../lib/settings-look";
import { SKINS, type Mode, type Skin } from "../lib/theme";
import { Mascot } from "./mascot";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

const SETTINGS_STATE_KEYS = stateKeys("settings");

export type SettingsStatus = "loading" | "ready" | "error";

/** The skin card figures are the full-length art of each skin. */
const SKIN_ART: Record<Skin, string> = {
  navy: "dress-full",
  hanfu: "hanfu-full",
  silver: "silver-full",
  street: "street-full",
};

/** The one inline edit row: a field and an index (-1 adds a new term). */
export interface TermEdit {
  field: PersonaField;
  index: number;
  draft: string;
}

export interface SettingsActions {
  onSection: (section: SettingsSection) => void;
  onRefresh: () => void;
  /** Retries the change that failed under a card. */
  onRetry: (card: LookCard) => void;
  onPickSkin: (skin: Skin) => void;
  onToggleTerm: (field: PersonaField, index: number) => void;
  onRemoveTerm: (field: PersonaField, index: number) => void;
  onStartEdit: (field: PersonaField, index: number) => void;
  onDraft: (text: string) => void;
  onSaveTerm: () => void;
  onCancelTerm: () => void;
  /** The slider moved: shown at once, not saved yet. */
  onStrictnessInput: (value: number) => void;
  /** The slider was released: saved. */
  onStrictnessCommit: (value: number) => void;
  onPickSet: (set: ExpressionSet) => void;
  onPickExpression: (state: ExpressionState, key: ExpressionKey) => void;
}

export interface SettingsViewProps {
  locale: Locale;
  section: SettingsSection;
  status: SettingsStatus;
  look: LookSettings;
  /** Cards whose last save failed. */
  failed: ReadonlySet<LookCard>;
  edit: TermEdit | null;
  artAvailable: boolean;
  mode: Mode;
  /** The chat commands section; it loads and saves on its own. */
  commands?: ReactNode;
  /** The time zone and quiet hours section; it loads and saves on its own. */
  time?: ReactNode;
  /** The commitment section; it only reads. */
  contract?: ReactNode;
  /** The memory section; it loads and saves on its own. */
  memory?: ReactNode;
  /** The model and key section; it loads and saves on its own. */
  model?: ReactNode;
  /** The chat channels, bank mail and calendars section. */
  channels?: ReactNode;
  actions: SettingsActions;
}

function PenIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 20h4L19 9l-4-4L4 16z" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

/** The alert line under a card heading when an instant save failed. */
function SaveFailed({
  locale,
  card,
  actions,
}: {
  locale: Locale;
  card: LookCard;
  actions: SettingsActions;
}) {
  return (
    <p role="alert" className="settings-alert">
      <span>{translate(locale, "settings.save_failed")}</span>
      <button type="button" className="settings-alert-retry" onClick={() => actions.onRetry(card)}>
        {translate(locale, "settings.retry")}
      </button>
    </p>
  );
}

function SkinCard({
  locale,
  look,
  failed,
  artAvailable,
  actions,
}: Pick<SettingsViewProps, "locale" | "look" | "failed" | "artAvailable" | "actions">) {
  const t = (key: string) => translate(locale, key);
  return (
    <section className="settings-card" aria-labelledby="settings-skin-title">
      <h2 id="settings-skin-title" className="settings-card-title">
        {t("settings.look.title")}
      </h2>
      {failed.has("skin") ? <SaveFailed locale={locale} card="skin" actions={actions} /> : null}
      <div className="settings-skins">
        {SKINS.map((skin) => (
          <button
            key={skin}
            type="button"
            className="settings-skin"
            aria-pressed={look.skin === skin}
            onClick={() => actions.onPickSkin(skin)}
          >
            <span className="settings-skin-art">
              <Mascot
                artKey={SKIN_ART[skin]}
                size="medium"
                alt=""
                available={artAvailable}
                mode="light"
              />
            </span>
            {t(`settings.skin.${skin}`)}
          </button>
        ))}
      </div>
      <p className="settings-note">{t("settings.look.mode_note")}</p>
    </section>
  );
}

function PersonaCard({
  locale,
  look,
  failed,
  edit,
  actions,
}: Pick<SettingsViewProps, "locale" | "look" | "failed" | "edit" | "actions">) {
  const t = (key: string) => translate(locale, key);
  return (
    <section className="settings-card" aria-labelledby="settings-persona-title">
      <div className="settings-card-head">
        <h2 id="settings-persona-title" className="settings-card-title">
          {t("settings.persona.title")}
        </h2>
        <span className="settings-note">{t("settings.persona.hint")}</span>
      </div>
      {failed.has("persona") ? (
        <SaveFailed locale={locale} card="persona" actions={actions} />
      ) : null}
      {PERSONA_KEYS.map(({ field }) => {
        const terms = look.persona[field][locale];
        const editing = edit?.field === field ? edit : null;
        return (
          <div key={field} className="settings-group">
            <span className="settings-group-title">{t(`settings.persona.group.${field}`)}</span>
            <div className="settings-terms">
              {terms.map((term, index) => (
                <span
                  key={`${index}-${term.text}`}
                  className="settings-term"
                  data-on={term.enabled ? "true" : "false"}
                >
                  <button
                    type="button"
                    className="settings-term-toggle"
                    aria-pressed={term.enabled}
                    onClick={() => actions.onToggleTerm(field, index)}
                  >
                    {term.text}
                  </button>
                  <button
                    type="button"
                    className="settings-term-icon"
                    aria-label={t("settings.persona.edit")}
                    onClick={() => actions.onStartEdit(field, index)}
                  >
                    <PenIcon />
                  </button>
                  <button
                    type="button"
                    className="settings-term-icon"
                    aria-label={t("settings.persona.delete")}
                    onClick={() => actions.onRemoveTerm(field, index)}
                  >
                    <CrossIcon />
                  </button>
                </span>
              ))}
              <button
                type="button"
                className="settings-add"
                disabled={terms.length >= PERSONA_TERMS_MAX}
                onClick={() => actions.onStartEdit(field, -1)}
              >
                {t("settings.persona.add")}
              </button>
              {editing ? (
                <form
                  className="settings-edit"
                  onSubmit={(e) => {
                    e.preventDefault();
                    actions.onSaveTerm();
                  }}
                >
                  <label className="settings-edit-field">
                    <span className="settings-sr">{t("settings.persona.input_label")}</span>
                    <input
                      type="text"
                      className="settings-input"
                      value={editing.draft}
                      maxLength={PERSONA_TERM_MAX_LENGTH}
                      placeholder={t("settings.persona.input_placeholder")}
                      onChange={(e) => actions.onDraft(e.target.value)}
                    />
                  </label>
                  <button type="submit" className="settings-save">
                    {t("settings.persona.save")}
                  </button>
                  <button type="button" className="settings-cancel" onClick={actions.onCancelTerm}>
                    {t("settings.persona.cancel")}
                  </button>
                </form>
              ) : null}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function StrictnessCard({
  locale,
  look,
  failed,
  actions,
}: Pick<SettingsViewProps, "locale" | "look" | "failed" | "actions">) {
  const t = (key: string) => translate(locale, key);
  const name = t(LOOK_STRICTNESS_NAMES[look.strictness - 1] ?? "settings.strict.name.3");
  return (
    <section className="settings-card settings-card-tight" aria-labelledby="settings-strict-title">
      <div className="settings-card-head">
        <h2 id="settings-strict-title" className="settings-card-title">
          {t("settings.strict.title")}
        </h2>
        <span className="settings-strict-value">{`${look.strictness} / 5 · ${name}`}</span>
      </div>
      {failed.has("strictness") ? (
        <SaveFailed locale={locale} card="strictness" actions={actions} />
      ) : null}
      <label className="settings-range">
        <span className="settings-sr">{t("settings.strict.label")}</span>
        <input
          type="range"
          min={1}
          max={5}
          step={1}
          value={look.strictness}
          onChange={(e) => actions.onStrictnessInput(Number(e.target.value))}
          onPointerUp={(e) => actions.onStrictnessCommit(Number(e.currentTarget.value))}
          onKeyUp={(e) => actions.onStrictnessCommit(Number(e.currentTarget.value))}
          onBlur={(e) => actions.onStrictnessCommit(Number(e.currentTarget.value))}
        />
      </label>
      <div className="settings-range-ends">
        <span>{t("settings.strict.low")}</span>
        <span>{t("settings.strict.high")}</span>
      </div>
    </section>
  );
}

function ExpressionsCard({
  locale,
  look,
  failed,
  artAvailable,
  mode,
  actions,
}: Pick<SettingsViewProps, "locale" | "look" | "failed" | "artAvailable" | "mode" | "actions">) {
  const t = (key: string) => translate(locale, key);
  return (
    <section className="settings-card" aria-labelledby="settings-expr-title">
      <h2 id="settings-expr-title" className="settings-card-title">
        {t("settings.expr.title")}
      </h2>
      {failed.has("expressions") ? (
        <SaveFailed locale={locale} card="expressions" actions={actions} />
      ) : null}
      <p className="settings-note">{t("settings.expr.help")}</p>
      <div role="group" aria-label={t("settings.expr.set_label")} className="settings-sets">
        {EXPRESSION_SETS.map((set) => (
          <button
            key={set}
            type="button"
            className="settings-set"
            aria-pressed={look.expressionSet === set}
            onClick={() => actions.onPickSet(set)}
          >
            {t(`settings.expr.set.${set}`)}
          </button>
        ))}
      </div>
      <ScrollArea
        label={t("settings.expr.list_label")}
        maxHeight="520px"
        className="settings-expr-list"
      >
        {EXPRESSION_STATES.map((state) => {
          const key = look.expressionMap[state];
          return (
            <div key={state} className="settings-expr-row">
              <div className="settings-expr-art">
                <Mascot
                  artKey={expressionArtKey(look.expressionSet, key)}
                  size="small"
                  alt=""
                  available={artAvailable}
                  mode={mode}
                />
              </div>
              <span className="settings-expr-text">
                <span className="settings-expr-title">
                  {t(`settings.expr.state.${state}.title`)}
                </span>
                <span className="settings-expr-note">{t(`settings.expr.state.${state}.note`)}</span>
              </span>
              <label className="settings-expr-select">
                {t("settings.expr.select_label")}
                <select
                  className="settings-input"
                  value={key}
                  onChange={(e) => {
                    const next = ExpressionKeySchema.safeParse(e.target.value);
                    if (next.success) actions.onPickExpression(state, next.data);
                  }}
                >
                  {ExpressionKeySchema.options.map((option) => (
                    <option key={option} value={option}>
                      {t(`settings.expr.option.${option}`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          );
        })}
      </ScrollArea>
    </section>
  );
}

function ComingSoon({ locale, section }: { locale: Locale; section: SettingsSection }) {
  return (
    <section className="settings-card">
      <h2 className="settings-card-title">{translate(locale, `settings.section.${section}`)}</h2>
      <p className="settings-note">{translate(locale, "settings.coming_soon")}</p>
    </section>
  );
}

/** Settings: the section menu, the open section, and its loading and error states. */
export function SettingsView(props: SettingsViewProps) {
  const { locale, section, status, look, actions } = props;
  const t = (key: string) => translate(locale, key);
  const built = section === "look" || section === "expr";
  let body;
  if (section === "cmd") body = props.commands;
  else if (section === "memory") body = props.memory;
  else if (section === "time") body = props.time;
  else if (section === "contract") body = props.contract;
  else if (section === "model") body = props.model;
  else if (section === "channels") body = props.channels;
  else if (!built) body = <ComingSoon locale={locale} section={section} />;
  else if (status === "loading")
    body = <ScreenState locale={locale} kind="loading" keys={SETTINGS_STATE_KEYS} height="16rem" />;
  else if (status === "error")
    body = (
      <ScreenState
        locale={locale}
        kind="error"
        keys={SETTINGS_STATE_KEYS}
        onRetry={actions.onRefresh}
      />
    );
  else if (section === "look")
    body = (
      <>
        <SkinCard
          locale={locale}
          look={look}
          failed={props.failed}
          artAvailable={props.artAvailable}
          actions={actions}
        />
        <PersonaCard
          locale={locale}
          look={look}
          failed={props.failed}
          edit={props.edit}
          actions={actions}
        />
        <StrictnessCard locale={locale} look={look} failed={props.failed} actions={actions} />
      </>
    );
  else
    body = (
      <ExpressionsCard
        locale={locale}
        look={look}
        failed={props.failed}
        artAvailable={props.artAvailable}
        mode={props.mode}
        actions={actions}
      />
    );

  return (
    <div className="settings">
      <nav aria-label={t("settings.menu.label")} className="settings-menu">
        <h1 className="settings-title">{t("settings.title")}</h1>
        {SETTINGS_SECTIONS.map((id) => (
          <button
            key={id}
            type="button"
            className="settings-menu-item"
            {...(id === section ? { "aria-current": "page" as const } : {})}
            onClick={() => actions.onSection(id)}
          >
            {t(`settings.section.${id}`)}
          </button>
        ))}
      </nav>
      <main className="settings-main">{body}</main>
    </div>
  );
}
