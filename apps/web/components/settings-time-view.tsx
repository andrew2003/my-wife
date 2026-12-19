"use client";

import { useEffect, useRef } from "react";
import { translate, type Locale } from "../lib/i18n";
import {
  zoneLabel,
  zoneOptions,
  type TimeCard,
  type TimeChange,
  type TimeValues,
} from "../lib/settings-time";
import { ScreenState, stateKeys } from "./screen-state";

const STATE_KEYS = stateKeys("settings");
const RESYNC_LINES = ["schedule", "quiet", "calendar", "closing", "records"] as const;

export interface TimeActions {
  onRefresh: () => void;
  onRetry: (card: TimeCard) => void;
  onZone: (zone: string) => void;
  onTime: (change: TimeChange) => void;
  onDigest: () => void;
  onPush: () => void;
}

export interface TimeViewProps {
  locale: Locale;
  status: "loading" | "ready" | "error";
  values: TimeValues;
  changedZone: string | null;
  browserZone: string;
  now: Date;
  failed: ReadonlySet<TimeCard>;
  push: { on: boolean; busy: boolean; errorKey: string | null };
  actions: TimeActions;
}

function Alert({
  locale,
  messageKey,
  onRetry,
}: {
  locale: Locale;
  messageKey: string;
  onRetry: () => void;
}) {
  return (
    <p role="alert" className="settings-alert">
      <span>{translate(locale, messageKey)}</span>
      <button type="button" className="settings-alert-retry" onClick={onRetry}>
        {translate(locale, "settings.retry")}
      </button>
    </p>
  );
}

/**
 * Saves on the native `change` event: React's `onChange` also fires for every `input` event.
 * A cleared field is not saved and goes back to the saved time when it loses focus.
 */
function TimeField({
  label,
  value,
  onSave,
}: {
  label: string;
  value: string;
  onSave: (value: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const save = useRef(onSave);
  save.current = onSave;

  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    const listener = () => {
      if (input.value !== "") save.current(input.value);
    };
    input.addEventListener("change", listener);
    return () => input.removeEventListener("change", listener);
  }, []);

  useEffect(() => {
    if (ref.current && ref.current.value !== value) ref.current.value = value;
  }, [value]);

  return (
    <label className="settings-field">
      {label}
      <input
        ref={ref}
        type="time"
        className="settings-input"
        defaultValue={value}
        onBlur={(e) => {
          if (e.currentTarget.value === "") e.currentTarget.value = value;
        }}
      />
    </label>
  );
}

function Switch({
  label,
  note,
  checked,
  busy = false,
  onToggle,
}: {
  label: string;
  note: string;
  checked: boolean;
  busy?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={busy}
      disabled={busy}
      className="settings-switch"
      onClick={onToggle}
    >
      <span className="settings-switch-text">
        <span className="settings-switch-label">{label}</span>
        <span className="settings-switch-note">{note}</span>
      </span>
      <span aria-hidden="true" className="settings-switch-track">
        <span className="settings-switch-thumb" />
      </span>
    </button>
  );
}

/** The two cards of the section: the time zone, then quiet hours and digests. */
export function SettingsTimeView(props: TimeViewProps) {
  const { locale, status, values, changedZone, browserZone, now, failed, push, actions } = props;
  const t = (key: string, params?: Record<string, string>) => translate(locale, key, params);

  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={STATE_KEYS} height="16rem" />;
  if (status === "error")
    return (
      <ScreenState locale={locale} kind="error" keys={STATE_KEYS} onRetry={actions.onRefresh} />
    );

  return (
    <>
      <section className="settings-card settings-card-even" aria-labelledby="settings-zone-title">
        <h2 id="settings-zone-title" className="settings-card-title">
          {t("settings.time.zone_title")}
        </h2>
        {failed.has("zone") ? (
          <Alert
            locale={locale}
            messageKey="settings.save_failed"
            onRetry={() => actions.onRetry("zone")}
          />
        ) : null}
        <p className="settings-note">{t("settings.time.zone_help")}</p>
        <label className="settings-field settings-zone">
          {t("settings.time.zone_label")}
          <select
            className="settings-input"
            value={values.zone}
            onChange={(e) => actions.onZone(e.target.value)}
          >
            {zoneOptions(values.zone, now, locale).map((zone) => (
              <option key={zone.value} value={zone.value}>
                {zone.label}
              </option>
            ))}
          </select>
        </label>
        {changedZone ? (
          <div role="status" className="settings-resync">
            <span className="settings-resync-title">
              {t("settings.time.switched", { zone: zoneLabel(changedZone, now, locale) })}
            </span>
            {RESYNC_LINES.map((line) => (
              <span key={line} className="settings-resync-line">
                {t(`settings.time.resync.${line}`)}
              </span>
            ))}
          </div>
        ) : null}
        <div className="settings-browser-zone">
          <span>
            {t("settings.time.browser_before")} <strong>{browserZone}</strong>
            {t("settings.time.browser_after")}
          </span>
        </div>
      </section>
      <section className="settings-card settings-card-even" aria-labelledby="settings-quiet-title">
        <h2 id="settings-quiet-title" className="settings-card-title">
          {t("settings.time.quiet_title")}
        </h2>
        {failed.has("quiet") ? (
          <Alert
            locale={locale}
            messageKey="settings.save_failed"
            onRetry={() => actions.onRetry("quiet")}
          />
        ) : null}
        {push.errorKey ? (
          <Alert locale={locale} messageKey={push.errorKey} onRetry={actions.onPush} />
        ) : null}
        <p className="settings-note">{t("settings.time.quiet_help")}</p>
        <div className="settings-times">
          <TimeField
            label={t("settings.time.quiet_from")}
            value={values.quiet.from}
            onSave={(from) =>
              actions.onTime({ key: "notify.quiet_hours", value: { ...values.quiet, from } })
            }
          />
          <TimeField
            label={t("settings.time.quiet_to")}
            value={values.quiet.to}
            onSave={(to) =>
              actions.onTime({ key: "notify.quiet_hours", value: { ...values.quiet, to } })
            }
          />
          <TimeField
            label={t("settings.time.morning")}
            value={values.morning}
            onSave={(value) => actions.onTime({ key: "notify.morning_digest_time", value })}
          />
          <TimeField
            label={t("settings.time.evening")}
            value={values.evening}
            onSave={(value) => actions.onTime({ key: "notify.evening_digest_time", value })}
          />
        </div>
        <Switch
          label={t("settings.time.digest")}
          note={t("settings.time.digest_note")}
          checked={values.digest}
          onToggle={actions.onDigest}
        />
        <Switch
          label={t("settings.time.push")}
          note={t("settings.time.push_note")}
          checked={push.on}
          busy={push.busy}
          onToggle={actions.onPush}
        />
      </section>
    </>
  );
}
