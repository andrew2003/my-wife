import {
  ExpressionKeySchema,
  type CustomCommandInput,
  type SystemCommand,
} from "@my-wife/contracts";
import {
  rowText,
  CUSTOM_KINDS,
  expressionName,
  isReady,
  nameTaken,
  tryCommand,
  type CmdDraft,
  type CustomKind,
  type TryResult,
} from "../lib/commands";
import { translate, type Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

const COMMANDS_STATE_KEYS = stateKeys("commands");

export type CommandsStatus = "loading" | "ready" | "error";

/** Refusal codes that have their own sentence; anything else shows the general one. */
const ALERT_CODES = [
  "duplicate_name",
  "shortcut_loop",
  "unknown_target",
  "unknown_command",
  "too_many_custom",
  "not_found",
  "invalid_request",
] as const;

export interface CommandsActions {
  onRefresh: () => void;
  /** Opens the empty form, or closes it. */
  onToggleForm: () => void;
  onPickKind: (kind: CustomKind) => void;
  onName: (raw: string) => void;
  onBody: (body: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onToggle: (command: CustomCommandInput) => void;
  onEdit: (command: CustomCommandInput) => void;
  onDelete: (command: CustomCommandInput) => void;
  /** Runs the failed write again. */
  onRetry: () => void;
  onTry: (text: string) => void;
}

export interface CommandsViewProps {
  locale: Locale;
  status: CommandsStatus;
  custom: CustomCommandInput[];
  system: SystemCommand[];
  /** The open form, or null while it is closed. */
  form: CmdDraft | null;
  /** The refusal code (or `failed`) of the last write that did not go through. */
  alert: string | null;
  busy: boolean;
  tryText: string;
  actions: CommandsActions;
}

/** A body that is just a raw key shows as the localized name, never as a key. */
function moodWords(body: string, locale: Locale): string {
  const key = ExpressionKeySchema.options.find((k) => k === body.trim().toLowerCase());
  return key ? expressionName(key, locale) : body;
}

function preview(locale: Locale, draft: CmdDraft): string {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  if (draft.name === "") return t("commands.preview.empty");
  const typed = draft.body.trim() === "" ? "…" : draft.body;
  const body = draft.kind === "mood" ? moodWords(typed, locale) : typed;
  if (draft.kind === "prompt")
    return t("commands.preview.prompt", {
      name: draft.name,
      content: t("commands.preview.content"),
      body: body.replace("{text}", t("commands.preview.content")),
    });
  if (draft.kind === "mood")
    return t("commands.preview.mood", {
      name: draft.name,
      message: t("commands.preview.message"),
      body,
    });
  return t("commands.preview.shortcut", { name: draft.name, body });
}

function tryAnswer(locale: Locale, result: TryResult): string {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  if (result.kind === "empty") return t("commands.try.empty");
  if (result.kind === "plain") return t("commands.try.plain");
  if (result.kind === "unknown") return t("commands.try.unknown");
  if (result.kind === "off") return t("commands.try.off", { name: result.name });
  return t("commands.try.hit", { name: result.name, description: result.description });
}

function Switch({
  on,
  label,
  disabled,
  onClick,
}: {
  on: boolean;
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on ? "true" : "false"}
      aria-label={label}
      className="cmd-switch"
      disabled={disabled}
      onClick={onClick}
    >
      <span className="cmd-switch-track" aria-hidden="true">
        <span className="cmd-switch-thumb" />
      </span>
    </button>
  );
}

function CommandForm({
  locale,
  draft,
  custom,
  system,
  actions,
}: Pick<CommandsViewProps, "locale" | "custom" | "system" | "actions"> & { draft: CmdDraft }) {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const ready = isReady(draft, custom, system, locale);
  const taken = nameTaken(draft, custom, system);
  return (
    <form
      className="cmd-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) actions.onSave();
      }}
    >
      <span className="cmd-form-title">
        {draft.orig ? t("commands.edit.title", { name: draft.orig }) : t("commands.add.title")}
      </span>
      <span className="cmd-step">{t("commands.add.step1")}</span>
      <div role="radiogroup" aria-label={t("commands.kind.label")} className="cmd-kinds">
        {CUSTOM_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            role="radio"
            aria-checked={draft.kind === kind ? "true" : "false"}
            className="cmd-kind"
            onClick={() => actions.onPickKind(kind)}
          >
            <span className="cmd-kind-title">{t(`commands.kind.${kind}`)}</span>
            <span className="cmd-kind-what">{t(`commands.kind.${kind}.what`)}</span>
            <span className="cmd-kind-example">{t(`commands.kind.${kind}.example`)}</span>
          </button>
        ))}
      </div>
      <span className="cmd-step">{t("commands.add.step2")}</span>
      <div className="cmd-fields">
        <label className="cmd-field">
          {t("commands.field.name")}
          <input
            type="text"
            className="settings-input"
            value={draft.name}
            placeholder={t("commands.name.placeholder")}
            onChange={(e) => actions.onName(e.target.value)}
          />
        </label>
        <label className="cmd-field">
          {t(`commands.body.${draft.kind}.label`)}
          <input
            type="text"
            className="settings-input"
            value={draft.body}
            placeholder={t(`commands.body.${draft.kind}.placeholder`)}
            onChange={(e) => actions.onBody(e.target.value)}
          />
        </label>
      </div>
      <div role="status" className="cmd-preview">
        {preview(locale, draft)}
      </div>
      <div className="cmd-form-actions">
        {ready ? (
          <button type="submit" className="settings-save">
            {t("commands.add.save")}
          </button>
        ) : (
          <>
            <button type="button" disabled aria-disabled="true" className="cmd-save-wait">
              {t("commands.add.save")}
            </button>
            <span className="settings-note">
              {taken ? t("commands.add.taken", { name: draft.name }) : t("commands.add.wait")}
            </span>
          </>
        )}
        <button type="button" className="settings-cancel" onClick={actions.onCancel}>
          {t("commands.add.cancel")}
        </button>
      </div>
    </form>
  );
}

function CustomCard(props: CommandsViewProps) {
  const { locale, custom, system, form, alert, actions } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  return (
    <section className="settings-card" aria-labelledby="commands-custom-title">
      <div className="cmd-head">
        <h2 id="commands-custom-title" className="settings-card-title">
          {t("commands.custom.title")}
        </h2>
        <button
          type="button"
          className="settings-save"
          aria-expanded={form ? "true" : "false"}
          onClick={actions.onToggleForm}
        >
          {form ? t("commands.add.close") : t("commands.add.open")}
        </button>
      </div>
      {alert !== null ? (
        <p role="alert" className="settings-alert">
          <span>
            {t(
              (ALERT_CODES as readonly string[]).includes(alert)
                ? `commands.error.${alert}`
                : "commands.save_failed",
            )}
          </span>
          <button type="button" className="settings-alert-retry" onClick={actions.onRetry}>
            {t("settings.retry")}
          </button>
        </p>
      ) : null}
      <span className="settings-note">{t("commands.custom.hint")}</span>
      {form ? (
        <CommandForm
          locale={locale}
          draft={form}
          custom={custom}
          system={system}
          actions={actions}
        />
      ) : null}
      <ScrollArea label={t("commands.custom.list_label")} maxHeight="320px" className="cmd-list">
        {custom.map((command) => (
          <div key={command.name} className="cmd-row">
            <Switch
              on={command.enabled}
              disabled={props.busy}
              label={`${t("commands.switch_label")} ${command.name}`}
              onClick={() => actions.onToggle(command)}
            />
            <span className="cmd-row-text">
              <span className="cmd-row-head">
                <span className="cmd-name">{`/${command.name}`}</span>
                <span className="cmd-chip">{t(`commands.kind.${command.kind}`)}</span>
              </span>
              <span className="cmd-desc">{rowText(command, system, locale)}</span>
            </span>
            <button
              type="button"
              className="settings-cancel"
              disabled={props.busy}
              onClick={() => actions.onEdit(command)}
            >
              {t("commands.action.edit")}
            </button>
            <button
              type="button"
              className="settings-cancel cmd-delete"
              disabled={props.busy}
              onClick={() => actions.onDelete(command)}
            >
              {t("commands.action.delete")}
            </button>
          </div>
        ))}
        {custom.length === 0 ? <span className="cmd-empty">{t("commands.empty")}</span> : null}
      </ScrollArea>
    </section>
  );
}

function SystemCard({ locale, system }: Pick<CommandsViewProps, "locale" | "system">) {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  return (
    <section className="settings-card" aria-labelledby="commands-system-title">
      <div className="settings-card-head cmd-system-head">
        <h2 id="commands-system-title" className="settings-card-title">
          {t("commands.system.title")}
        </h2>
        <span className="cmd-chip cmd-chip-muted">{t("commands.system.always_on")}</span>
      </div>
      <ScrollArea
        label={t("commands.system.list_label")}
        maxHeight="380px"
        className="cmd-list cmd-list-tight"
      >
        {system.map((command) => (
          <div key={command.id} className="cmd-row">
            <span className="cmd-sys-name">
              <span className="cmd-name">{`/${command.name}`}</span>
              {command.aliases.length > 0 ? (
                <span className="cmd-alias">
                  {t("commands.system.aliases", {
                    aliases: command.aliases.map((a) => `/${a}`).join(", "),
                  })}
                </span>
              ) : null}
            </span>
            <span className="cmd-desc cmd-sys-desc">{t(command.descriptionKey)}</span>
            <span className="cmd-chip">{t(`commands.group.${command.group}`)}</span>
          </div>
        ))}
      </ScrollArea>
    </section>
  );
}

function TryCard({
  locale,
  custom,
  system,
  tryText,
  actions,
}: Pick<CommandsViewProps, "locale" | "custom" | "system" | "tryText" | "actions">) {
  const t = (key: string) => translate(locale, key);
  return (
    <section className="settings-card" aria-labelledby="commands-try-title">
      <h2 id="commands-try-title" className="settings-card-title">
        {t("commands.try.title")}
      </h2>
      <label className="cmd-try">
        <span className="settings-sr">{t("commands.try.label")}</span>
        <input
          type="text"
          className="settings-input"
          value={tryText}
          placeholder={t("commands.try.placeholder")}
          onChange={(e) => actions.onTry(e.target.value)}
        />
      </label>
      <span role="status" className="cmd-preview cmd-try-result">
        {tryAnswer(locale, tryCommand(tryText, custom, system, locale))}
      </span>
    </section>
  );
}

/** The chat commands section of Settings: own commands, the system list, and a try box. */
export function CommandsView(props: CommandsViewProps) {
  const { locale, status, actions } = props;
  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={COMMANDS_STATE_KEYS} height="16rem" />;
  if (status === "error")
    return (
      <ScreenState
        locale={locale}
        kind="error"
        keys={COMMANDS_STATE_KEYS}
        onRetry={actions.onRefresh}
      />
    );
  return (
    <>
      <CustomCard {...props} />
      <SystemCard locale={locale} system={props.system} />
      <TryCard
        locale={locale}
        custom={props.custom}
        system={props.system}
        tryText={props.tryText}
        actions={actions}
      />
    </>
  );
}
