import type { RoutineLevel, RoutineView } from "@my-wife/contracts";
import { useEffect, useId, useRef, type RefObject } from "react";
import { translate, type Locale } from "../lib/i18n";
import { localDayAndTime } from "../lib/dashboard";
import {
  checkinMethodsFor,
  heldByDay,
  LEVEL_ORDER,
  type EditDraft,
  type RoutinesUi,
} from "../lib/routines";
import { weekdayKey } from "../lib/schedule-screen";
import { isPhotoWake, needsWakeConsent } from "../lib/wake-consent";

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
  /** "Allow" and "Cancel" of the consent step inside the edit panel. */
  allowEdit: () => void;
  cancelEditConsent: () => void;
  cancelPending: (id: string) => void;
  retry: () => void;
}

type T = (key: string, params?: Record<string, string | number>) => string;

export const routineName = (t: T, routine: RoutineView) =>
  routine.name ?? t(`routines.name.${routine.id}`);

/** Weekday and `DD/MM` of a local `YYYY-MM-DD` day. */
const dayParams = (t: T, day: string) => ({
  weekday: t(`routines.weekday_long.${weekdayKey(day)}`),
  date: `${day.slice(8, 10)}/${day.slice(5, 7)}`,
});

/** One sentence for each day on which held values take effect; empty when nothing is held. */
function heldText(t: T, r: RoutineView, timeZone: string): string {
  const change = {
    time: () => t("routines.held.time", { time: r.time }),
    method: () => t(`routines.held.method.${r.commit.method}`),
    graceMinutes: () => t("routines.held.graceMinutes", { grace: r.commit.graceMinutes }),
    faultWeight: () => t("routines.held.faultWeight", { weight: r.commit.faultWeight }),
  };
  return heldByDay(r, timeZone)
    .map(({ day, fields }, i) =>
      t(i === 0 ? "routines.held" : "routines.held.more", {
        ...dayParams(t, day),
        changes: fields.map((field) => change[field]()).join(", "),
      }),
    )
    .join(" ");
}

/** Describes what is enforced now, which a held change leaves on the earlier values. */
function levelNote(t: T, r: RoutineView): string {
  const how = t(`routines.how.${r.inForce.method}`);
  let note: string;
  if (r.level === "track") note = t("routines.note.track", { how });
  else if (r.level === "commit") {
    note = t("routines.note.commit", {
      how,
      time: r.inForce.dueTime,
      grace: r.inForce.graceMinutes,
      weight: r.inForce.faultWeight,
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

/**
 * The wake photo consent question of a panel; renders nothing while there is none. The focus
 * moves into it when it appears, and back to the panel when it goes.
 */
function ConsentStep({
  t,
  ask,
  busy,
  panel,
}: {
  t: T;
  ask: RoutinesUi["consent"];
  busy: boolean;
  panel: RefObject<HTMLDivElement | null>;
}) {
  const asking = ask !== null;
  const titleId = useId();
  const group = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asking) group.current?.focus();
    // A field that is being edited keeps the focus, for example the method that ended the step.
    else if (asked.current && !panel.current?.contains(document.activeElement)) {
      panel.current?.focus();
    }
    asked.current = asking;
  }, [asking, panel]);
  // A disabled "Allow" drops the focus; bring it back to the consent step after a failure.
  const failed = Boolean(ask?.errorKey) && !busy;
  useEffect(() => {
    if (failed) group.current?.focus();
  }, [failed]);
  if (!ask) return null;
  return (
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
  );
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
  const panel = useRef<HTMLDivElement>(null);
  return (
    <div className="routine-panel" ref={panel} tabIndex={-1}>
      <p className="routine-note">{t("routines.legend.commit")}</p>
      <p className="routine-note">
        {t("routines.confirm.detail", {
          grace: r.inForce.graceMinutes,
          weight: r.inForce.faultWeight,
        })}
      </p>
      <p className="routine-note">{t("routines.confirm.loosening")}</p>
      <ConsentStep t={t} ask={ask} busy={ui.busy} panel={panel} />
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

/** The edit panel; asks for a missing wake photo consent between the fields and the actions. */
function EditPanel({
  t,
  routine: r,
  name,
  draft,
  ui,
  actions,
}: {
  t: T;
  routine: RoutineView;
  name: string;
  draft: EditDraft;
  ui: RoutinesUi;
  actions: RoutinesActions;
}) {
  const ask = isPhotoWake(r.id, draft.method) ? ui.editConsent : null;
  const panel = useRef<HTMLDivElement>(null);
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
    <div className="routine-panel" ref={panel} tabIndex={-1}>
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
            {checkinMethodsFor(r.id, r.commit.method).map((m) => (
              <option key={m} value={m}>
                {t(`routines.method.${m}`)}
              </option>
            ))}
          </select>
        </label>
        {field("weight", "routines.field.weight", "number", draft.weight)}
      </div>
      <ConsentStep t={t} ask={ask} busy={ui.busy} panel={panel} />
      {/* Keys keep a focused button from turning into another one when the step comes or goes. */}
      <div className="routines-actions">
        {ask ? (
          <>
            <button
              key="allow"
              type="button"
              className="routines-button"
              disabled={ui.busy}
              onClick={actions.allowEdit}
            >
              {t("privacy.consent.grant")}
            </button>
            <button
              key="cancel"
              type="button"
              className="routines-button routines-button-line"
              onClick={actions.cancelEditConsent}
            >
              {t("routines.confirm.cancel")}
            </button>
          </>
        ) : (
          <>
            <button
              key="done"
              type="button"
              className="routines-button"
              disabled={ui.busy}
              onClick={() => actions.done(r, name)}
            >
              {t("routines.done")}
            </button>
            <button
              key="delete"
              type="button"
              className="routines-button routines-button-line routines-button-delete"
              disabled={ui.busy}
              onClick={() => actions.remove(r.id)}
            >
              {t("routines.delete")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** One routine: level switch, note, pending and held changes, edit panel and the week's marks. */
export function RoutineCard({ locale, timeZone, routine: r, ui, actions }: CardProps) {
  const t: T = (key, params) => translate(locale, key, params);
  const name = routineName(t, r);
  const draft = ui.editId === r.id ? ui.editDraft : null;
  const pending = r.pendingChange;
  let pendingText = "";
  if (pending) {
    const { day } = localDayAndTime(new Date(pending.effectiveFrom), timeZone);
    pendingText = t("routines.pending", {
      ...dayParams(t, day),
      level: t(`routines.level.${pending.to}`),
    });
  }
  const held = heldText(t, r, timeZone);
  return (
    <section className="routine-card" data-routine={r.id}>
      <div className="routine-head">
        <h2 className="routine-name">{name}</h2>
        <span className="routine-head-side">
          <span className="routine-time">{r.inForce.time}</span>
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
      {held ? (
        <div className="routine-pending" role="status">
          <span>{held}</span>
        </div>
      ) : null}
      {draft ? (
        <EditPanel t={t} routine={r} name={name} draft={draft} ui={ui} actions={actions} />
      ) : null}
      {ui.errorId === r.id ? (
        <p className="routines-error" role="alert">
          {t(ui.errorKey ?? "routines.error.save")}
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
