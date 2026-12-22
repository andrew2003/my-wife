import { translate, type Locale } from "../lib/i18n";
import { stampOf, type ModelState } from "../lib/settings-model";
import { CardState } from "./settings-card-state";
import { ScrollArea } from "./ui";

export interface ModelActions {
  onKeyButton: () => void;
  onDraft: (text: string) => void;
  onTest: () => void;
  onRefresh: () => void;
}

export interface ModelViewProps {
  locale: Locale;
  state: ModelState;
  now: Date;
  actions: ModelActions;
}

type T = (key: string, params?: Record<string, string>) => string;

/**
 * The pill of the last test call, or null. A success is not shown under an alert; a failure is the
 * last recorded test of the stored key.
 */
function pillOf(t: T, state: ModelState, now: Date): { text: string; failed: boolean } | null {
  const last = state.key?.lastTest;
  const failed = last != null && last.result !== "ok";
  if (!failed && (state.alertKey || !state.key)) return null;
  if (!failed && state.justTested) return { text: t("settings.model.just_ok"), failed };
  if (!last) return null;
  const stamp = stampOf(last.at, state.zone, now);
  const time = stamp.today ? stamp.time : `${stamp.time} ${stamp.day}`;
  return { text: t(`settings.model.last_${failed ? "failed" : "ok"}`, { time }), failed };
}

function listTime(t: T, state: ModelState, fetchedAt: string, now: Date): string {
  if (state.fresh) return t("settings.model.just_now");
  const stamp = stampOf(fetchedAt, state.zone, now);
  return stamp.today
    ? t("settings.model.today", { time: stamp.time })
    : `${stamp.day} ${stamp.time}`;
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="settings-tile">
      <span className="settings-tile-label">{label}</span>
      <span className="settings-tile-value">{value}</span>
    </div>
  );
}

/** "Model and key": the API key is the only thing entered; provider and model are read-only. */
export function SettingsModelView({ locale, state, now, actions }: ModelViewProps) {
  const t: T = (key, params) => translate(locale, key, params);
  const { key, models, fetchedAt, editing } = state;
  const pill = pillOf(t, state, now);
  const unset = t("settings.model.unset");
  const listedAt = key && models.length > 0 ? fetchedAt : null;
  // A key saved without a hint (ADR 0140) reads as a fixed mask.
  const lastFour = key?.lastFour;
  const savedLine = lastFour ? "key_hint" : "key_saved";
  const keyLine = editing ? "key_editing" : key ? savedLine : "unset";

  return (
    <section className="settings-card settings-card-even" aria-labelledby="settings-model-title">
      <h2 id="settings-model-title" className="settings-card-title">
        {t("settings.section.model")}
      </h2>
      <p className="settings-note">{t("settings.model.help")}</p>
      {state.status !== "ready" ? (
        <CardState locale={locale} status={state.status} onRetry={actions.onRefresh} />
      ) : (
        <>
          <form
            className="settings-contract-row"
            onSubmit={(e) => {
              e.preventDefault();
              actions.onKeyButton();
            }}
          >
            <span className="settings-key-text">
              <span className="settings-key-label">{t("settings.model.key")}</span>
              <span className="settings-note">
                {t(`settings.model.${keyLine}`, { lastFour: lastFour ?? "" })}
              </span>
            </span>
            {editing ? (
              <label className="settings-key-field">
                <span className="settings-sr">{t("settings.model.new_key")}</span>
                <input
                  type="password"
                  className="settings-input"
                  value={state.draft}
                  placeholder={t("settings.model.new_key_placeholder")}
                  autoComplete="off"
                  onChange={(e) => actions.onDraft(e.target.value)}
                />
              </label>
            ) : null}
            <button type="submit" className="settings-cancel" disabled={state.busy !== null}>
              {t(editing ? "settings.model.save" : "settings.model.replace")}
            </button>
            <button
              type="button"
              className="settings-save"
              disabled={!key || state.busy !== null}
              aria-busy={state.busy === "test"}
              onClick={actions.onTest}
            >
              {t("settings.model.test")}
            </button>
          </form>
          {state.alertKey ? (
            <p role="alert" className="settings-alert">
              {t(state.alertKey)}
            </p>
          ) : null}
          {pill ? (
            <span
              role="status"
              className="settings-chip settings-pill"
              data-tone={pill.failed ? "late" : "ok"}
            >
              {pill.text}
            </span>
          ) : null}
          <div className="settings-tiles">
            <Tile
              label={t("settings.model.provider")}
              value={key ? t(`onboarding.connect.key.provider.${key.provider}`) : unset}
            />
            <Tile
              label={t("settings.model.current")}
              value={key && key.model !== "unknown" ? key.model : unset}
            />
          </div>
          {listedAt ? (
            <>
              <h3 className="settings-subtitle">{t("settings.model.list")}</h3>
              <ScrollArea
                label={t("settings.model.list_label")}
                maxHeight="240px"
                className="settings-model-list"
              >
                {models.map((name) => {
                  const inUse = name === key?.model;
                  return (
                    <div key={name} className="settings-contract-row">
                      <span className="settings-model-name">{name}</span>
                      <span className="settings-chip" data-tone={inUse ? "ok" : "soft"}>
                        {t(inUse ? "settings.model.in_use" : "settings.model.available")}
                      </span>
                      {inUse ? null : (
                        <span className="settings-model-command">
                          {t("settings.model.switch", { name })}
                        </span>
                      )}
                    </div>
                  );
                })}
              </ScrollArea>
            </>
          ) : null}
          <p className="settings-note">
            {listedAt
              ? `${t("settings.model.updated", { time: listTime(t, state, listedAt, now) })} `
              : ""}
            {t("settings.model.switch_help")}
          </p>
          <a className="settings-contract-link settings-start" href="/inbox">
            {t("settings.model.open_inbox")}
          </a>
        </>
      )}
    </section>
  );
}
