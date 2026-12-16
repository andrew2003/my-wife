import { translate, type Locale } from "../lib/i18n";
import { formatVnd } from "../lib/money-input";
import { focusText, lunarCell, monthTitle, weekdayLabel, weekLabel } from "../lib/schedule-format";
import {
  blockKind,
  monthGrid,
  weekDaysOf,
  type DayBlock,
  type DaysData,
  type DayOutcome,
  type Loadable,
  type ScheduleSettings,
} from "../lib/schedule-screen";
import type { Review } from "../lib/weekly-review";
import { ScreenState, stateKeys } from "./screen-state";

export type ReviewState = Loadable<Review> | { status: "empty" };

const WEEKDAY_LONG = new Set([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

/** One review sentence from its message key; null when the locale has no text for the key. */
export function noteText(
  locale: Locale,
  note: { messageKey: string; params: Record<string, string | number> },
): string | null {
  const params: Record<string, string | number> = { ...note.params };
  const weekday = params.weekday;
  if (typeof weekday === "string" && WEEKDAY_LONG.has(weekday)) {
    params.weekday = translate(locale, `schedule.weekday_long.${weekday}`);
  }
  if (typeof params.block === "string") {
    params.blockLower = params.block.toLocaleLowerCase(locale === "vi" ? "vi-VN" : "en-US");
  }
  if (typeof params.excessVnd === "number") params.amount = formatVnd(params.excessVnd);
  const text = translate(locale, note.messageKey, params);
  return text === note.messageKey ? null : text;
}

export function WeekPanel(props: {
  locale: Locale;
  today: string;
  settings: ScheduleSettings;
  days: Loadable<DaysData>;
  onRetry: () => void;
}) {
  const { locale, today, settings } = props;
  const t = (key: string) => translate(locale, key);
  const keys = stateKeys("schedule");
  if (props.days.status !== "ready" || today === "") {
    return (
      <section className="schedule-card" role="tabpanel">
        {props.days.status === "loading" || today === "" ? (
          <ScreenState locale={locale} kind="loading" keys={keys} />
        ) : (
          <ScreenState locale={locale} kind="error" keys={keys} onRetry={props.onRetry} />
        )}
      </section>
    );
  }
  const byDate = new Map(props.days.data.days.map((d) => [d.date, d]));
  return (
    <section className="schedule-card" role="tabpanel" aria-label={t("schedule.tab.week")}>
      <div className="schedule-card-head">
        <span className="schedule-card-title">
          {weekLabel(locale, today, settings.weekStartDay)}
        </span>
        <span className="schedule-legend">
          <span>
            <i data-tone="ok" />
            {t("schedule.chip.done")}
          </span>
          <span>
            <i data-tone="late" />
            {t("schedule.week.late")}
          </span>
          <span>
            <i data-tone="now" />
            {t("schedule.chip.in_progress")}
          </span>
        </span>
      </div>
      <div className="schedule-week-scroll">
        <div className="schedule-week">
          {weekDaysOf(today, settings.weekStartDay).map((date) => {
            const entry = byDate.get(date);
            return (
              <div key={date} className="schedule-week-col" data-week-day={date}>
                <div className="schedule-week-head" data-today={date === today}>
                  <span>{weekdayLabel(locale, date)}</span>
                  <span>{Number(date.slice(8))}</span>
                </div>
                {entry?.dayOff ? (
                  <span className="schedule-week-off">{t("schedule.day_off")}</span>
                ) : (
                  (entry?.blocks ?? []).map((b: DayBlock) => (
                    <div
                      key={b.id}
                      className="schedule-week-item"
                      data-kind={blockKind(b.occurrence.state)}
                    >
                      <small>{b.start}</small>
                      <span>{b.name}</span>
                    </div>
                  ))
                )}
              </div>
            );
          })}
        </div>
      </div>
      <a className="schedule-button schedule-button-line" href="/schedule/timetable">
        {t("schedule.week.edit")}
      </a>
    </section>
  );
}

function dotOf(outcome: DayOutcome | undefined): "all_done" | "something_late" | "none" {
  return outcome === "all_done" || outcome === "something_late" ? outcome : "none";
}

export function MonthPanel(props: {
  locale: Locale;
  today: string;
  settings: ScheduleSettings;
  days: Loadable<DaysData>;
  onRetry: () => void;
}) {
  const { locale, today, settings } = props;
  const t = (key: string) => translate(locale, key);
  const keys = stateKeys("schedule");
  if (props.days.status !== "ready" || today === "") {
    return (
      <section className="schedule-card" role="tabpanel">
        {props.days.status === "loading" || today === "" ? (
          <ScreenState locale={locale} kind="loading" keys={keys} />
        ) : (
          <ScreenState locale={locale} kind="error" keys={keys} onRetry={props.onRetry} />
        )}
      </section>
    );
  }
  const byDate = new Map(props.days.data.days.map((d) => [d.date, d]));
  const grid = monthGrid(today, settings.weekStartDay);
  return (
    <section className="schedule-card" role="tabpanel" aria-label={t("schedule.tab.month")}>
      <div className="schedule-card-head">
        <span className="schedule-card-title">{monthTitle(locale, today)}</span>
        <span className="schedule-legend">
          <span>{t("schedule.month.legend_solar")}</span>
          <span>{t("schedule.month.legend_lunar")}</span>
          <span>
            <i data-tone="ok" />
            {t("schedule.month.all_done")}
          </span>
          <span>
            <i data-tone="gold" />
            {t("schedule.month.something_late")}
          </span>
        </span>
      </div>
      <div className="schedule-month">
        {weekDaysOf(today, settings.weekStartDay).map((d) => (
          <span key={d} className="schedule-month-weekday">
            {weekdayLabel(locale, d)}
          </span>
        ))}
        {grid.map((date) => {
          const inMonth = date.slice(0, 7) === today.slice(0, 7);
          const isToday = date === today;
          const dot = inMonth && date < today ? dotOf(byDate.get(date)?.outcome) : "none";
          const lunar = inMonth ? lunarCell(locale, date) : { text: "", strong: false };
          return (
            <div
              key={date}
              className="schedule-cell"
              data-cell={date}
              data-today={isToday}
              data-dot={dot}
              data-in-month={inMonth}
            >
              <span className="schedule-cell-solar">{inMonth ? Number(date.slice(8)) : ""}</span>
              <span className="schedule-cell-lunar" data-strong={lunar.strong}>
                {lunar.text}
              </span>
              <span className="schedule-dot" data-dot={dot} />
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function ReviewPanel(props: {
  locale: Locale;
  today: string;
  review: ReviewState;
  onRetry: () => void;
}) {
  const { locale, review, today } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const keys = stateKeys("schedule", {
    empty: "schedule.review_empty",
    error: "schedule.review_error",
  });
  if (review.status === "loading")
    return (
      <section className="schedule-card" role="tabpanel">
        <ScreenState locale={locale} kind="loading" keys={keys} />
      </section>
    );
  if (review.status === "error")
    return (
      <section className="schedule-card" role="tabpanel">
        <ScreenState locale={locale} kind="error" keys={keys} onRetry={props.onRetry} />
      </section>
    );
  if (review.status === "empty")
    return (
      <section className="schedule-card" role="tabpanel">
        <ScreenState locale={locale} kind="empty" keys={keys} />
      </section>
    );
  const r = review.data;
  const sentences = (notes: Review["notes"]["wentWell"]) =>
    notes.map((n) => noteText(locale, n)).filter((x): x is string => x !== null);
  const well = sentences(r.notes.wentWell);
  const watch = sentences(r.notes.watchOut);
  return (
    <div className="schedule-panel" role="tabpanel" aria-label={t("schedule.tab.review")}>
      <div className="schedule-tiles">
        <section className="schedule-tile">
          <span className="schedule-card-label">{t("schedule.review.tasks_done")}</span>
          <span className="schedule-tile-value">
            {r.tasks.completed}{" "}
            <small>{t("schedule.review.tasks_of", { total: r.tasks.planned })}</small>
          </span>
        </section>
        <section className="schedule-tile">
          <span className="schedule-card-label">{t("schedule.review.late")}</span>
          <span className="schedule-tile-value">{r.late.count}</span>
        </section>
        <section className="schedule-tile">
          <span className="schedule-card-label">{t("schedule.review.focus")}</span>
          <span className="schedule-tile-value">{focusText(locale, r.focus.minutes)}</span>
        </section>
        <section className="schedule-tile">
          <span className="schedule-card-label">{t("schedule.review.faults")}</span>
          <span className="schedule-tile-value">
            {r.faults.totalPoints}{" "}
            <small>{t("schedule.faults.of_max", { max: r.faults.scaleMax })}</small>
          </span>
        </section>
      </div>
      <section className="schedule-card">
        <span className="schedule-card-title">{t("schedule.review.per_day")}</span>
        <div className="schedule-bars">
          {r.tasks.perDay.map((d) => {
            const pct = d.planned === 0 ? 0 : Math.min(100, (d.completed / d.planned) * 100);
            const gold = d.day < today && d.completed < d.planned;
            return (
              <div key={d.day} className="schedule-bar">
                <span>{`${d.completed}/${d.planned}`}</span>
                <div className="schedule-bar-track">
                  <div
                    className="schedule-bar-fill"
                    data-tone={gold ? "gold" : "ok"}
                    style={{ height: `${pct}%` }}
                  />
                </div>
                <span className="schedule-bar-name">{weekdayLabel(locale, d.day)}</span>
              </div>
            );
          })}
        </div>
      </section>
      {well.length > 0 || watch.length > 0 ? (
        <div className="schedule-notes">
          {well.length > 0 ? (
            <section className="schedule-note-card" data-tone="well">
              <h2>{t("schedule.review.went_well")}</h2>
              {well.map((text) => (
                <p key={text}>{text}</p>
              ))}
            </section>
          ) : null}
          {watch.length > 0 ? (
            <section className="schedule-note-card" data-tone="watch">
              <h2>{t("schedule.review.watch_out")}</h2>
              {watch.map((text) => (
                <p key={text}>{text}</p>
              ))}
            </section>
          ) : null}
        </div>
      ) : null}
      <a className="schedule-button" href="/schedule/timetable">
        {t("schedule.review.open_sheet")}
      </a>
    </div>
  );
}
