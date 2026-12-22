import type { CalendarProvider } from "@my-wife/contracts";
import type { ReactNode } from "react";
import {
  anyConnected,
  CONTENT_KINDS,
  INTERVAL_CHOICES,
  kindEnabled,
  noteOf,
  PROVIDERS,
  stampOf,
  tableRows,
  type CalendarData,
  type Cell,
  type ContentKind,
} from "../lib/calendar-connect";
import { translate, type Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { Skeleton } from "./ui";

export type AlertArea = "auto" | "google" | "apple" | "content" | "table";

export interface CalendarConnectViewProps {
  locale: Locale;
  status: "loading" | "error" | "ready";
  data: CalendarData | null;
  nowMs: number;
  /** The action that is running, for example `sync.google`; every control waits for it. */
  busy: string | null;
  /** Locale key of the refusal in each card. */
  alerts: Partial<Record<AlertArea, string>>;
  /** "Sync now" just succeeded for these providers. */
  justSynced: Partial<Record<CalendarProvider, boolean>>;
  justCompared: boolean;
  appleId: string;
  applePassword: string;
  onRetry: () => void;
  onInterval: (minutes: number) => void;
  onSync: (provider: CalendarProvider) => void;
  onDisconnect: (provider: CalendarProvider) => void;
  onConnectGoogle: () => void;
  onAppleId: (value: string) => void;
  onApplePassword: (value: string) => void;
  onConnectApple: () => void;
  onToggle: (kind: ContentKind) => void;
  onCompare: () => void;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;
type Ready = CalendarConnectViewProps & { data: CalendarData };

const lock = (props: CalendarConnectViewProps, action: string) => ({
  disabled: props.busy !== null,
  "aria-busy": props.busy === action || undefined,
});

function Alert({ props, area }: { props: Ready; area: AlertArea }) {
  const { alerts, data, locale } = props;
  const failedLastSync =
    (area === "google" || area === "apple") &&
    data.status[area].connected &&
    data.status[area].lastResult === "failed";
  const key = alerts[area] ?? (failedLastSync ? "calendar_connect.error.sync" : undefined);
  return key ? (
    <p className="calconn-alert" role="alert">
      {translate(locale, key)}
    </p>
  ) : null;
}

function AutoSync({ props, t }: { props: Ready; t: Translate }) {
  const { settings, status } = props.data;
  const next = anyConnected(status) ? status.nextAutoSyncAt : null;
  const stamp = next ? stampOf(next, props.nowMs, settings.timeZone) : null;
  return (
    <section className="calconn-card">
      <h2 className="calconn-heading">{t("auto.title")}</h2>
      <span className="calconn-text">
        {t("auto.sentence_before")}{" "}
        <strong>{t("auto.sentence_every", { minutes: settings.intervalMinutes })}</strong>{" "}
        {t("auto.sentence_after")}
      </span>
      <div role="group" aria-label={t("auto.group")} className="calconn-cycle">
        <span className="calconn-cycle-label">{t("auto.cycle")}</span>
        {INTERVAL_CHOICES.map((minutes) => (
          <button
            key={minutes}
            type="button"
            className="calconn-pill"
            aria-pressed={minutes === settings.intervalMinutes}
            onClick={() => props.onInterval(minutes)}
            {...lock(props, `interval.${minutes}`)}
          >
            {t("auto.minutes", { minutes })}
          </button>
        ))}
      </div>
      {stamp ? (
        <span className="calconn-muted">
          {t("auto.next", { when: t(`next.${stamp.day}`, { ...stamp }) })}
        </span>
      ) : null}
      <Alert props={props} area="auto" />
    </section>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="calconn-row">
      <span>{label}</span>
      <span className="calconn-row-value">{value}</span>
    </div>
  );
}

function Connected({ props, t, id }: { props: Ready; t: Translate; id: CalendarProvider }) {
  const { accountLabel, lastSyncedAt } = props.data.status[id];
  const last = () => {
    if (props.justSynced[id]) return t("just_now");
    if (!lastSyncedAt) return t("last.never");
    const stamp = stampOf(lastSyncedAt, props.nowMs, props.data.settings.timeZone);
    return t(`last.${stamp.day}`, { ...stamp });
  };
  return (
    <div className="calconn-rows">
      {accountLabel ? (
        <Row label={t(id === "apple" ? "row.apple_id" : "row.account")} value={accountLabel} />
      ) : null}
      <Row label={t("row.calendar")} value={t("row.calendar_name")} />
      <Row label={t("row.last")} value={last()} />
      <div className="calconn-actions">
        <button
          type="button"
          className="calconn-primary"
          onClick={() => props.onSync(id)}
          {...lock(props, `sync.${id}`)}
        >
          {t("sync")}
        </button>
        <button
          type="button"
          className="calconn-disconnect"
          onClick={() => props.onDisconnect(id)}
          {...lock(props, `disconnect.${id}`)}
        >
          {t("disconnect")}
        </button>
      </div>
    </div>
  );
}

function GoogleForm({ props, t }: { props: Ready; t: Translate }) {
  return (
    <div className="calconn-form">
      <span className="calconn-text calconn-muted-text">{t("google.help")}</span>
      <button
        type="button"
        className="calconn-primary calconn-connect"
        onClick={props.onConnectGoogle}
        {...lock(props, "connect.google")}
      >
        {t("google.connect")}
      </button>
    </div>
  );
}

function AppleForm({ props, t }: { props: Ready; t: Translate }) {
  const ready = props.appleId.trim() !== "" && props.applePassword.trim() !== "";
  return (
    <form
      className="calconn-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) props.onConnectApple();
      }}
    >
      <label className="calconn-field">
        {t("row.apple_id")}
        <input
          type="email"
          name="appleId"
          autoComplete="off"
          placeholder={t("apple.id_placeholder")}
          value={props.appleId}
          onChange={(e) => props.onAppleId(e.target.value)}
        />
      </label>
      <label className="calconn-field">
        {t("apple.password")}
        <input
          type="password"
          name="applePassword"
          autoComplete="off"
          placeholder={t("apple.password_placeholder")}
          value={props.applePassword}
          onChange={(e) => props.onApplePassword(e.target.value)}
        />
      </label>
      <span className="calconn-fine">{t("apple.help")}</span>
      {ready ? (
        <button
          type="submit"
          className="calconn-primary calconn-connect"
          {...lock(props, "connect.apple")}
        >
          {t("apple.connect")}
        </button>
      ) : (
        <div className="calconn-waiting-row">
          <button type="button" className="calconn-waiting" disabled aria-disabled="true">
            {t("apple.connect")}
          </button>
          <span className="calconn-muted">{t("apple.hint")}</span>
        </div>
      )}
    </form>
  );
}

function ProviderCard({ props, t, id }: { props: Ready; t: Translate; id: CalendarProvider }) {
  const { connected } = props.data.status[id];
  let body: ReactNode = <Connected props={props} t={t} id={id} />;
  if (!connected) {
    body = id === "google" ? <GoogleForm props={props} t={t} /> : <AppleForm props={props} t={t} />;
  }
  return (
    <section className="calconn-card calconn-provider">
      <div className="calconn-head">
        <h2 className="calconn-provider-title">
          {translate(props.locale, `schedule.provider.${id}`)}
        </h2>
        <span className="calconn-chip" data-on={connected || undefined}>
          <span className="calconn-dot" />
          {t(connected ? "status.on" : "status.off")}
        </span>
      </div>
      {body}
      <Alert props={props} area={id} />
    </section>
  );
}

function Content({ props, t }: { props: Ready; t: Translate }) {
  return (
    <section className="calconn-card">
      <h2 className="calconn-heading">{t("content.title")}</h2>
      <span className="calconn-muted calconn-help">{t("content.help")}</span>
      {CONTENT_KINDS.map((kind) => (
        <button
          key={kind}
          type="button"
          role="switch"
          aria-checked={kindEnabled(props.data.settings.content, kind)}
          className="settings-switch"
          onClick={() => props.onToggle(kind)}
          {...lock(props, `content.${kind}`)}
        >
          <span className="settings-switch-text">
            <span className="settings-switch-label">{t(`content.${kind}`)}</span>
            <span className="settings-switch-note">{t(`content.${kind}_note`)}</span>
          </span>
          <span aria-hidden="true" className="settings-switch-track">
            <span className="settings-switch-thumb" />
          </span>
        </button>
      ))}
      <Alert props={props} area="content" />
    </section>
  );
}

/** A count of one takes the singular key. */
const counted = (t: Translate, key: string, params: Record<string, string | number>) =>
  t(params.count === 1 ? `${key}_one` : key, params);

function TableCell({ cell, t }: { cell: Cell; t: Translate }) {
  return (
    <td data-tone={cell.tone}>
      {cell.count === undefined ? t(cell.key) : counted(t, cell.key, { count: cell.count })}
    </td>
  );
}

function Comparison({ props, t }: { props: Ready; t: Translate }) {
  const { data } = props;
  const note = noteOf(data, props.justCompared);
  const noteText = () => {
    const stamp = stampOf(note!.at, props.nowMs, data.settings.timeZone);
    const time = stamp.day === "today" ? stamp.time : t("next.date", { ...stamp });
    return note!.parts
      .map((part, index) =>
        // Only the first sentence says when the comparison was made.
        counted(t, index === 0 ? part.key : `${part.key}_more`, {
          time,
          ...(part.count === undefined ? {} : { count: part.count }),
          provider: (part.providers ?? [])
            .map((p) => translate(props.locale, `schedule.provider.${p}`))
            .join(", "),
        }),
      )
      .join(" ");
  };
  return (
    <section className="calconn-card calconn-comparison">
      <div className="calconn-head">
        <h2 className="calconn-heading">{t("table.title")}</h2>
        <button
          type="button"
          className="calconn-compare"
          onClick={props.onCompare}
          {...lock(props, "compare")}
          {...(anyConnected(data.status) ? {} : { disabled: true })}
          data-unavailable={anyConnected(data.status) ? undefined : true}
        >
          {t("table.again")}
        </button>
      </div>
      <span className="calconn-muted calconn-help">{t("table.help")}</span>
      <div className="calconn-scroll" role="region" aria-label={t("table.title")} tabIndex={0}>
        <table className="calconn-table">
          <colgroup>
            <col className="calconn-col-kind" />
            {["web", ...PROVIDERS].map((column) => (
              <col key={column} className="calconn-col" />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th scope="col">{t("table.kind")}</th>
              <th scope="col">{t("table.site")}</th>
              {PROVIDERS.map((p) => (
                <th key={p} scope="col">
                  {translate(props.locale, `schedule.provider.${p}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tableRows(data).map((row) => (
              <tr key={row.kind}>
                <th scope="row">{t(`content.${row.kind}`)}</th>
                <TableCell cell={row.web} t={t} />
                <TableCell cell={row.google} t={t} />
                <TableCell cell={row.apple} t={t} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {note ? (
        <span role="status" className="calconn-note" data-tone={note.tone}>
          {noteText()}
        </span>
      ) : null}
      <Alert props={props} area="table" />
    </section>
  );
}

/** Calendar connection (`CalendarConnect` artboard). */
export function CalendarConnectView(props: CalendarConnectViewProps) {
  const { locale, status, data } = props;
  const t: Translate = (key, params) => translate(locale, `calendar_connect.${key}`, params);
  const keys = stateKeys("calendar_connect");
  let body: ReactNode;
  if (status === "error") {
    body = <ScreenState locale={locale} kind="error" keys={keys} onRetry={props.onRetry} />;
  } else if (status === "loading" || !data) {
    body = (
      <>
        <div className="calconn-card">
          <ScreenState locale={locale} kind="loading" keys={keys} height="7rem" />
        </div>
        <div className="calconn-providers" aria-hidden="true">
          {PROVIDERS.map((p) => (
            <div key={p} className="calconn-card calconn-provider">
              <Skeleton label="" height="11rem" />
            </div>
          ))}
        </div>
        <div className="calconn-card" aria-hidden="true">
          <Skeleton label="" height="12rem" />
        </div>
      </>
    );
  } else {
    const ready = { ...props, data };
    body = (
      <>
        <AutoSync props={ready} t={t} />
        <div className="calconn-providers">
          {PROVIDERS.map((id) => (
            <ProviderCard key={id} id={id} props={ready} t={t} />
          ))}
        </div>
        <Content props={ready} t={t} />
        <Comparison props={ready} t={t} />
      </>
    );
  }
  return (
    <main className="calconn">
      <a className="calconn-back" href="/schedule">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
        {t("back")}
      </a>
      <h1 className="calconn-title">{t("title")}</h1>
      <p className="calconn-intro">{t("intro")}</p>
      {body}
    </main>
  );
}
