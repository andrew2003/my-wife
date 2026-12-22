import type { FaultEntry } from "@my-wife/contracts";
import { localDayAndTime } from "../lib/dashboard";
import { translate, type Locale } from "../lib/i18n";
import {
  addRequest,
  faultSummary,
  LEVEL_ORDER,
  START_LEVELS,
  weekLabel,
  type RoutinesData,
  type RoutinesUi,
} from "../lib/routines";
import { weekdayKey } from "../lib/schedule-screen";
import { PENALTIES_TAB_URL } from "../lib/budget-penalties";
import { formatWakeTime } from "../lib/wake";
import { useArt } from "./art-context";
import { Mascot } from "./mascot";
import { RoutineCard, type RoutinesActions } from "./routine-card";
import { ScreenState, stateKeys } from "./screen-state";

export type RoutinesStatus = "loading" | "ready" | "empty" | "error";

export interface RoutinesViewProps {
  locale: Locale;
  status: RoutinesStatus;
  data: RoutinesData | null;
  ui: RoutinesUi;
  actions: RoutinesActions;
}

type T = (key: string, params?: Record<string, string | number>) => string;

/** Today's wake challenge; shown only while wake-up is at Commit and a challenge exists. */
function Banner({ t, data }: { t: T; data: RoutinesData }) {
  const art = useArt();
  const { wake, timeZone, routines } = data;
  if (!wake || routines.find((r) => r.id === "wake")?.level !== "commit") return null;
  const passed = wake.state === "graded" && wake.grade === "pass";
  const failed = wake.state === "graded" && !passed;
  let line = "";
  if (passed && wake.wakeTime) {
    line = t("routines.banner.confirmed", {
      time: formatWakeTime(wake.wakeTime, timeZone),
      punctuality: t(wake.onTime ? "routines.banner.on_time" : "routines.banner.late"),
    });
  } else if (wake.state !== "graded") {
    line = t("routines.banner.waiting", { time: formatWakeTime(wake.expiresAt, timeZone) });
  }
  return (
    <section className="routines-banner">
      <span className="routines-chibi">
        <Mascot artKey="chibi-joy" size="small" alt="" available={art.available} />
      </span>
      <div className="routines-banner-text">
        <span className="routines-banner-label">{t("routines.banner.label")}</span>
        <span className="routines-banner-prompt">{t(wake.messageKey, wake.params)}</span>
        {line ? <span className="routines-banner-line">{line}</span> : null}
      </div>
      {passed ? <span className="routines-banner-chip">{t("routines.banner.awake")}</span> : null}
      {failed ? (
        <span className="routines-banner-chip routines-banner-chip-failed">
          {t("routines.banner.not_confirmed")}
        </span>
      ) : null}
    </section>
  );
}

function AddForm({ t, ui, actions }: { t: T; ui: RoutinesUi; actions: RoutinesActions }) {
  const draft = ui.addDraft;
  const ready = addRequest(draft) !== null && !ui.busy;
  return (
    <section className="routines-card">
      <h2 className="routines-card-title">{t("routines.add.title")}</h2>
      <div className="routines-add-fields">
        <label className="routines-field">
          {t("routines.add.name")}
          <input
            className="routines-input"
            type="text"
            value={draft.name}
            placeholder={t("routines.add.placeholder")}
            onChange={(e) => actions.setAdd({ name: e.target.value })}
          />
        </label>
        <label className="routines-field">
          {t("routines.field.time")}
          <input
            className="routines-input"
            type="time"
            value={draft.time}
            onChange={(e) => actions.setAdd({ time: e.target.value })}
          />
        </label>
        <label className="routines-field">
          {t("routines.add.level")}
          <select
            className="routines-input"
            value={draft.level}
            onChange={(e) => actions.setAdd({ level: e.target.value as typeof draft.level })}
          >
            {START_LEVELS.map((level) => (
              <option key={level} value={level}>
                {t(`routines.level.${level}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button
        type="button"
        className={ready ? "routines-button" : "routines-button routines-button-waiting"}
        disabled={!ready}
        onClick={actions.save}
      >
        {t("routines.add.save")}
      </button>
      {ui.errorId === "add" ? (
        <p className="routines-error" role="alert">
          {t("routines.error.save")}
        </p>
      ) : null}
    </section>
  );
}

function faultText(t: T, fault: FaultEntry, timeZone: string): string {
  const { day } = localDayAndTime(new Date(fault.occurredAt), timeZone);
  const noPhoto = fault.type === "wake_late" && fault.block && fault.block.actualAt === null;
  return t(fault.points === 1 ? "routines.faults.item_one" : "routines.faults.item_other", {
    what: t(`routines.faults.what.${noPhoto ? "wake_no_photo" : fault.type}`),
    weekday: t(`routines.weekday_long.${weekdayKey(day)}`),
    date: `${day.slice(8, 10)}/${day.slice(5, 7)}`,
    points: fault.points,
  });
}

function Faults({ t, data }: { t: T; data: RoutinesData }) {
  const { weekPoints, earlier } = faultSummary(data);
  const sentences: string[] = [];
  if (weekPoints !== null) {
    sentences.push(t("routines.faults.this_week", { points: weekPoints }));
  }
  if (earlier) {
    const count = earlier.faults.length;
    sentences.push(
      t(count === 1 ? "routines.faults.earlier_one" : "routines.faults.earlier_other", {
        week: weekLabel(earlier.firstDay),
        count,
        list: earlier.faults.map((f) => faultText(t, f, data.timeZone)).join("; "),
      }),
    );
  }
  return (
    <section className="routines-card">
      <h2 className="routines-card-title">{t("routines.faults.title")}</h2>
      {sentences.length > 0 ? <p className="routines-faults">{sentences.join(" ")}</p> : null}
      <p className="routines-muted">{t("routines.faults.help")}</p>
      <a className="routines-button" href={PENALTIES_TAB_URL}>
        {t("routines.faults.open")}
      </a>
    </section>
  );
}

/** Presentational routines screen of the `Routines` artboard; state lives in the client wrapper. */
export function RoutinesView({ locale, status, data, ui, actions }: RoutinesViewProps) {
  const t: T = (key, params) => translate(locale, key, params);
  const shown = data && (status === "ready" || status === "empty") ? data : null;
  return (
    <div className="routines">
      <div className="routines-head">
        <h1 className="routines-title">{t("routines.title")}</h1>
        {shown ? (
          <button
            type="button"
            className="routines-button"
            aria-expanded={ui.addOpen}
            onClick={actions.toggleAdd}
          >
            {t(ui.addOpen ? "routines.close" : "routines.add")}
          </button>
        ) : null}
      </div>
      {status === "loading" ? (
        <ScreenState locale={locale} kind="loading" keys={stateKeys("routines")} />
      ) : null}
      {status === "error" ? (
        <ScreenState
          locale={locale}
          kind="error"
          keys={stateKeys("routines")}
          onRetry={actions.retry}
        />
      ) : null}
      {shown && status === "empty" ? (
        <>
          {ui.addOpen ? <AddForm t={t} ui={ui} actions={actions} /> : null}
          <ScreenState locale={locale} kind="empty" keys={stateKeys("routines")} />
        </>
      ) : null}
      {shown && status === "ready" ? (
        <>
          <Banner t={t} data={shown} />
          <div className="routines-legend">
            {LEVEL_ORDER.map((level) => (
              <div key={level} className="routines-legend-card">
                <span className="routines-legend-name">{t(`routines.level.${level}`)}</span>
                <span className="routines-legend-text">{t(`routines.legend.${level}`)}</span>
              </div>
            ))}
          </div>
          <p className="routines-muted">{t("routines.help")}</p>
          {ui.addOpen ? <AddForm t={t} ui={ui} actions={actions} /> : null}
          <div className="routines-grid">
            {shown.routines.map((routine) => (
              <RoutineCard
                key={routine.id}
                locale={locale}
                timeZone={shown.timeZone}
                routine={routine}
                ui={ui}
                actions={actions}
              />
            ))}
          </div>
          <Faults t={t} data={shown} />
        </>
      ) : null}
    </div>
  );
}
