import type { RoutineLevel, RoutineView } from "@my-wife/contracts";
import { useEffect, useId, useRef } from "react";
import { translate, type Locale } from "../lib/i18n";
import { localDayAndTime } from "../lib/dashboard";
import { CHECKIN_METHODS, LEVEL_ORDER, type EditDraft, type RoutinesUi } from "../lib/routines";
import { weekdayKey } from "../lib/schedule-screen";
import { needsWakeConsent } from "../lib/wake-consent";

export interface RoutinesActions {
  toggleAdd: () => void;
  setAdd: (patch: Partial<RoutinesUi["addDraft"]>) => void;
  save: () => void;
  toggleEdit: (routine: RoutineView, shownName: string) => void;
  setEdit: (patch: Partial<EditDraft>) => void;
  done: (routine: RoutineView, shownName: string) => void;
  remove: (id: string) => void;
  pick: (routine: RoutineView, level: RoutineLevel) => void;
  allow: () => void;
  confirm: (routine: RoutineView) => void;
  cancelConfirm: () => void;
  cancelPending: (id: string) => void;
  retry: () => void;
}

type T = (key: string, params?: Record<string, string | number>) => string;

export const routineName = (t: T, routine: RoutineView) =>
  routine.name ?? t(`routines.name.${routine.id}`);

function levelNote(t: T, r: RoutineView): string {
  const how = t(`routines.how.${r.commit.method}`);
  let note: string;
  if (r.level === "track") note = t("routines.note.track", { how });
  else if (r.level === "commit") {
    note = t("routines.note.commit", {
      how,
      time: r.time,
      grace: r.commit.graceMinutes,
      weight: r.commit.faultWeight,
    });
  } else note = t(`routines.legend.${r.level}`);
  return r.level !== "off" && r.leadMinutes > 0
    ? `${note} ${t("routines.note.reminder", { lead: r.leadMinutes })}`
    : note;
}

interface CardProps {
  locale: Locale;
  timeZone: string;
  routine: RoutineView;
  ui: RoutinesUi;
  actions: RoutinesActions;
}

/** The confirmation of Commit; asks for a missing wake photo consent before "Commit". */
function ConfirmPanel({
  t,
  routine: r,
  ui,
  actions,
}: {
  t: T;
  routine: RoutineView;
  ui: RoutinesUi;
  actions: RoutinesActions;
}) {
  const ask = needsWakeConsent(r) ? ui.consent : null;
  const asking = ask !== null;
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  // Focus follows the consent step: into it when it appears, back to the panel when it goes.
  useEffect(() => {
    if (asking) group.current?.focus();
    else if (asked.current) panel.current?.focus();
    asked.current = asking;
  }, [asking]);
  // A disabled "Allow" drops the focus; bring it back to the consent step after a failure.
  const failed = Boolean(ask?.errorKey) && !ui.busy;
  useEffect(() => {
    if (failed) group.current?.focus();
  }, [failed]);
  return (
    <div className="routine-panel" ref={panel} tabIndex={-1}>
      <p className="routine-note">{t("routines.legend.commit")}</p>
      <p className="routine-note">
        {t("routines.confirm.detail", {
          grace: r.commit.graceMinutes,
          weight: r.commit.faultWeight,
        })}
      </p>
      {ask ? (
        <>
          <div role="group" aria-labelledby={titleId} tabIndex={-1} ref={group}>
            <p id={titleId} className="routine-note">
              {t("privacy.consent.wake_photo")}
            </p>
            <p className="routine-note">{t("privacy.consent.wake_photo.help")}</p>
          </div>
          {ask.errorKey ? (
            <p className="routines-error" role="alert">
              {t(ask.errorKey)}
            </p>
          ) : null}
        </>
      ) : null}
      <div className="routines-actions">
        {ask ? (
          <button
            key="allow"
            type="button"
            className="routines-button"
            disabled={ui.busy}
            onClick={actions.allow}
          >
            {t("privacy.consent.grant")}
          </button>
        ) : (
          <button
            key="commit"
            type="button"
            className="routines-button"
            disabled={ui.busy}
            onClick={() => actions.confirm(r)}
          >
            {t("routines.confirm.accept")}
          </button>
        )}
        <button
          type="button"
          className="routines-button routines-button-line"
          onClick={actions.cancelConfirm}
        >
          {t("routines.confirm.cancel")}
        </button>
      </div>
    </div>
  );
}

/** One routine: level switch, note, pending change, edit panel and the week's marks. */
export function RoutineCard({ locale, timeZone, routine: r, ui, actions }: CardProps) {
  const t: T = (key, params) => translate(locale, key, params);
  const name = routineName(t, r);
  const draft = ui.editId === r.id ? ui.editDraft : null;
  const pending = r.pendingChange;
  let pendingText = "";
  if (pending) {
    const { day } = localDayAndTime(new Date(pending.effectiveFrom), timeZone);
    pendingText = t("routines.pending", {
      weekday: t(`routines.weekday_long.${weekdayKey(day)}`),
      date: `${day.slice(8, 10)}/${day.slice(5, 7)}`,
      level: t(`routines.level.${pending.to}`),
    });
  }
  const field = (
    key: keyof EditDraft,
    label: string,
    type: "text" | "time" | "number",
    value: string,
  ) => (
    <label className="routines-field">
      {t(label)}
      <input
        className="routines-input"
        type={type}
        {...(type === "number" ? { min: 0, step: 1, inputMode: "numeric" as const } : {})}
        value={value}
        onChange={(e) => actions.setEdit({ [key]: e.target.value })}
      />
    </label>
  );
  return (
    <section className="routine-card" data-routine={r.id}>
      <div className="routine-head">
        <h2 className="routine-name">{name}</h2>
        <span className="routine-head-side">
          <span className="routine-time">{r.time}</span>
          <button
            type="button"
            className="routines-button routines-button-line"
            aria-expanded={draft !== null}
            onClick={() => actions.toggleEdit(r, name)}
          >
            {t(draft ? "routines.close" : "routines.edit")}
          </button>
        </span>
      </div>
      <div className="routine-levels" role="group" aria-label={t("routines.level.label")}>
        {LEVEL_ORDER.map((level) => (
          <button
            key={level}
            type="button"
            className="routine-level"
            aria-pressed={level === r.level}
            data-pending={pending?.to === level}
            disabled={ui.busy}
            onClick={() => actions.pick(r, level)}
          >
            {t(`routines.level.${level}`)}
          </button>
        ))}
      </div>
      <p className="routine-note">{levelNote(t, r)}</p>
      {ui.confirmId === r.id ? <ConfirmPanel t={t} routine={r} ui={ui} actions={actions} /> : null}
      {pending ? (
        <div className="routine-pending" role="status">
          <span>{pendingText}</span>
          <button type="button" disabled={ui.busy} onClick={() => actions.cancelPending(r.id)}>
            {t("routines.pending.cancel")}
          </button>
        </div>
      ) : null}
      {draft ? (
        <div className="routine-panel">
          <div className="routine-fields">
            {field("name", "routines.field.name", "text", draft.name)}
            {field("time", "routines.field.time", "time", draft.time)}
            {field("lead", "routines.field.lead", "number", draft.lead)}
            {field("grace", "routines.field.grace", "number", draft.grace)}
            <label className="routines-field">
              {t("routines.field.method")}
              <select
                className="routines-input"
                value={draft.method}
                onChange={(e) => actions.setEdit({ method: e.target.value })}
              >
                {CHECKIN_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {t(`routines.method.${m}`)}
                  </option>
                ))}
              </select>
            </label>
            {field("weight", "routines.field.weight", "number", draft.weight)}
          </div>
          <div className="routines-actions">
            <button
              type="button"
              className="routines-button"
              disabled={ui.busy}
              onClick={() => actions.done(r, name)}
            >
              {t("routines.done")}
            </button>
            <button
              type="button"
              className="routines-button routines-button-line routines-button-delete"
              disabled={ui.busy}
              onClick={() => actions.remove(r.id)}
            >
              {t("routines.delete")}
            </button>
          </div>
        </div>
      ) : null}
      {ui.errorId === r.id ? (
        <p className="routines-error" role="alert">
          {t("routines.error.save")}
        </p>
      ) : null}
      <div className="routine-week">
        {r.week.map(({ date, mark }) => {
          const day = t(`routines.weekday.${weekdayKey(date)}`);
          return (
            <span key={date} className="routine-day" data-mark={mark}>
              <span aria-hidden="true">{day}</span>
              <span className="home-sr-only">{`${day}: ${t(`routines.mark.${mark}`)}`}</span>
            </span>
          );
        })}
      </div>
    </section>
  );
}
