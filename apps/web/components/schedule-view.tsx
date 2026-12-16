"use client";

import { useState } from "react";
import { formatRemaining } from "../lib/countdown";
import { translate, type Locale } from "../lib/i18n";
import { dayTitle, lunarTitle, weekdayLabel } from "../lib/schedule-format";
import {
  blockKind,
  blockNote,
  canAskLeave,
  canFinishEarly,
  chipKey,
  defaultBlock,
  monitoringText,
  repeatText,
  secondsLeft,
  SCHEDULE_TABS,
  weekDaysOf,
  type DayBlock,
  type DayData,
  type DaysData,
  type Loadable,
  type ScheduleSettings,
  type ScheduleTab,
  type SyncChips,
  type Text,
} from "../lib/schedule-screen";
import { MonthPanel, ReviewPanel, WeekPanel, type ReviewState } from "./schedule-panels";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea } from "./ui";

/** What the user did on the followed block in this visit; the sentence needs the reason. */
export interface ClosedAction {
  blockId: string;
  kind: "finish_early" | "leave";
  reason?: string;
}

export interface ScheduleViewProps {
  locale: Locale;
  tab: ScheduleTab;
  /** The user's today (`YYYY-MM-DD` in `calendar.time_zone`) and the clock, both parameters. */
  today: string;
  nowMs: number;
  settings: ScheduleSettings;
  /** The device can open a camera (decided in the browser). */
  hasCamera: boolean;
  day: Loadable<DayData>;
  days: Loadable<DaysData>;
  chips: Loadable<SyncChips>;
  review: ReviewState;
  /** Block picked with "Details"; null follows the running block. */
  selectedId: string | null;
  closed: ClosedAction | null;
  actionError: Text | null;
  pending: boolean;
  onTab: (tab: ScheduleTab) => void;
  onSelect: (id: string) => void;
  onFinishEarly: (block: DayBlock) => void;
  onLeave: (block: DayBlock, reason: string) => void;
  onRetryDay: () => void;
  onRetryReview: () => void;
}

type T = (key: string, params?: Record<string, string | number>) => string;
const text = (t: T, v: Text) => t(v.key, v.params);

const TAB_KEY: Record<ScheduleTab, string> = {
  today: "schedule.tab.today",
  week: "schedule.tab.week",
  month: "schedule.tab.month",
  review: "schedule.tab.review",
};

function CalendarChips(props: { locale: Locale; zone: string; chips: Loadable<SyncChips> }) {
  const t: T = (k, p) => translate(props.locale, k, p);
  const { chips } = props;
  if (chips.status === "loading")
    return (
      <span className="schedule-chip" role="status">
        {t("schedule.sync.loading")}
      </span>
    );
  if (chips.status === "error")
    return <span className="schedule-chip schedule-chip-off">{t("schedule.sync.unknown")}</span>;
  const one = (name: string, p: SyncChips["google"]) => {
    if (!p.connected)
      return (
        <a key={name} className="schedule-chip schedule-chip-off" href="/schedule/calendar">
          <span className="schedule-chip-dot" />
          {t("schedule.chip.not_connected", { name })}
        </a>
      );
    return (
      <span key={name} className="schedule-chip">
        <span className="schedule-chip-dot" />
        {p.lastSyncedAt
          ? t("schedule.chip.synced", { name, time: hm(p.lastSyncedAt, props.zone) })
          : t("schedule.chip.connected", { name })}
      </span>
    );
  };
  return (
    <>
      {one(t("schedule.provider.google"), chips.data.google)}
      {one(t("schedule.provider.apple"), chips.data.apple)}
    </>
  );
}

function hm(iso: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("hour")}:${get("minute")}`;
}

function DayStrip(props: ScheduleViewProps) {
  const { locale, today, settings, days } = props;
  const byDate = new Map(
    (days.status === "ready" ? days.data.days : []).map((d) => [d.date, d.outcome]),
  );
  return (
    <div className="schedule-strip">
      {weekDaysOf(today, settings.weekStartDay).map((date) => {
        const isToday = date === today;
        const outcome = byDate.get(date);
        // Today shows today's style, never the outcome dot; future days show no dot.
        const dot = isToday
          ? "today"
          : date < today && (outcome === "all_done" || outcome === "something_late")
            ? outcome
            : "none";
        return (
          <div
            key={date}
            className="schedule-strip-day"
            data-day={date}
            data-today={isToday}
            data-dot={dot}
          >
            <span className="schedule-strip-name">{weekdayLabel(locale, date)}</span>
            <span className="schedule-strip-date">{Number(date.slice(8))}</span>
            <span className="schedule-dot" />
          </div>
        );
      })}
    </div>
  );
}

/** A task block names its task, so the focus screen opens that session. */
function focusHref({ occurrence }: DayBlock): string {
  return occurrence.id && !occurrence.routine
    ? `/schedule/focus?taskId=${encodeURIComponent(occurrence.id)}`
    : "/schedule/focus";
}

function HeroCard(props: ScheduleViewProps & { block: DayBlock }) {
  const { locale, block, nowMs, closed } = props;
  const t: T = (k, p) => translate(locale, k, p);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const state = block.occurrence.state;
  const running = state === "in_progress";
  const record = closed && closed.blockId === block.id ? closed : null;
  const isClosed =
    record !== null ||
    state === "finished_early" ||
    state === "leave_requested" ||
    state === "leave_granted";
  const label = isClosed
    ? t(
        state === "finished_early" || record?.kind === "finish_early"
          ? "schedule.hero.finished_early"
          : "schedule.hero.leave_requested",
      )
    : running
      ? t("schedule.hero.in_progress")
      : t(chipKey(state));
  const closedNote = record
    ? record.kind === "finish_early"
      ? t("schedule.hero.note_finished")
      : t("schedule.hero.note_leave", { reason: record.reason ?? "" })
    : null;
  const finish = canFinishEarly(block);
  const leave = canAskLeave(block, nowMs);

  return (
    <section className="schedule-hero" aria-label={t("schedule.hero.label")}>
      <span className="schedule-hero-label">{label}</span>
      <span className="schedule-hero-title">{block.name}</span>
      {running ? (
        <span
          className="schedule-hero-count"
          role="timer"
          aria-label={t("schedule.hero.time_left")}
        >
          {formatRemaining(secondsLeft(block, nowMs))}
        </span>
      ) : null}
      {running && block.monitored ? (
        <span className="schedule-hero-note">{t("schedule.hero.camera_note")}</span>
      ) : null}
      {running ? (
        <a className="schedule-hero-link" href={focusHref(block)}>
          {t("schedule.hero.open_focus")}
        </a>
      ) : null}
      {props.actionError ? (
        <p className="schedule-error-line" role="alert">
          {text(t, props.actionError)}
        </p>
      ) : null}
      {closedNote ? (
        <div className="schedule-hero-closed" role="status">
          {closedNote}
        </div>
      ) : null}
      {!isClosed && !asking && (finish || leave) ? (
        <div className="schedule-hero-actions">
          {finish ? (
            <button
              type="button"
              className="schedule-hero-button schedule-hero-button-solid"
              disabled={props.pending}
              onClick={() => props.onFinishEarly(block)}
            >
              {t("schedule.hero.finish_early")}
            </button>
          ) : null}
          {leave ? (
            <button
              type="button"
              className="schedule-hero-button"
              disabled={props.pending}
              onClick={() => setAsking(true)}
            >
              {t("schedule.hero.ask_leave")}
            </button>
          ) : null}
        </div>
      ) : null}
      {!isClosed && asking && leave ? (
        <div className="schedule-hero-form">
          <label className="schedule-hero-field">
            {t("schedule.hero.reason_label")}
            <input
              type="text"
              value={reason}
              placeholder={t("schedule.hero.reason_placeholder")}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="schedule-hero-actions">
            <button
              type="button"
              className="schedule-hero-button schedule-hero-button-solid"
              disabled={reason.trim() === "" || props.pending}
              onClick={() => props.onLeave(block, reason.trim())}
            >
              {t("schedule.hero.send_reason")}
            </button>
            <button
              type="button"
              className="schedule-hero-button"
              onClick={() => {
                setAsking(false);
                setReason("");
              }}
            >
              {t("schedule.hero.cancel")}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function DetailsCard(props: ScheduleViewProps & { block: DayBlock }) {
  const { locale, block, settings, chips } = props;
  const t: T = (k, p) => translate(locale, k, p);
  const repeat = repeatText(block.repeatDays);
  const repeatLabel =
    repeat.key === "schedule.repeat.range"
      ? t(repeat.key, {
          from: t(`calendar.weekday.${repeat.params.from}`),
          to: t(`calendar.weekday.${repeat.params.to}`),
        })
      : repeat.key === "schedule.repeat.list"
        ? t(repeat.key, {
            days: String(repeat.params.days)
              .split(",")
              .map((d) => t(`calendar.weekday.${d}`))
              .join(", "),
          })
        : text(t, repeat);
  const when = block.end !== block.start ? `${block.start} – ${block.end}` : block.start;
  const monitoring = monitoringText(block, {
    hasCamera: props.hasCamera,
    supervision: settings.supervision,
    zone: settings.timeZone,
  });
  const provider = (connected: boolean | null) =>
    connected === null ? (
      <span className="schedule-detail-off">—</span>
    ) : connected ? (
      <span className="schedule-detail-ok">{t("schedule.details.synced")}</span>
    ) : (
      <span className="schedule-detail-off">{t("schedule.details.not_connected")}</span>
    );
  const google = chips.status === "ready" ? chips.data.google.connected : null;
  const apple = chips.status === "ready" ? chips.data.apple.connected : null;
  return (
    <section className="schedule-card" aria-label={t("schedule.details.label")}>
      <span className="schedule-card-label">
        {t("schedule.details.title", { title: block.name })}
      </span>
      <div className="schedule-detail-line">
        <span>{t("schedule.details.time")}</span>
        <span>{when}</span>
      </div>
      <div className="schedule-detail-line">
        <span>{t("schedule.details.repeat")}</span>
        <span>{repeatLabel}</span>
      </div>
      <div className="schedule-detail-line">
        <span>{t("schedule.details.monitoring")}</span>
        <span>{text(t, monitoring)}</span>
      </div>
      <div className="schedule-detail-line">
        <span>{t("schedule.provider.google")}</span>
        {provider(google)}
      </div>
      <div className="schedule-detail-line">
        <span>{t("schedule.provider.apple")}</span>
        {provider(apple)}
      </div>
      <div className="schedule-detail-actions">
        <a className="schedule-button" href="/schedule/timetable">
          {t("schedule.details.edit")}
        </a>
        {google ? (
          <a
            className="schedule-button schedule-button-line"
            href="https://calendar.google.com"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("schedule.details.open_calendar")}
          </a>
        ) : null}
      </div>
    </section>
  );
}

function FaultsCard(props: ScheduleViewProps) {
  const { locale, review } = props;
  const t: T = (k, p) => translate(locale, k, p);
  const keys = stateKeys("schedule", {
    empty: "schedule.review_empty",
    error: "schedule.review_error",
  });
  return (
    <section className="schedule-card" aria-label={t("schedule.faults.title")}>
      <span className="schedule-card-label">{t("schedule.faults.title")}</span>
      {review.status === "loading" ? (
        <ScreenState locale={locale} kind="loading" keys={keys} height="3rem" />
      ) : review.status === "error" ? (
        <ScreenState locale={locale} kind="error" keys={keys} onRetry={props.onRetryReview} />
      ) : review.status === "empty" ? (
        <ScreenState locale={locale} kind="empty" keys={keys} />
      ) : (
        <>
          <span className="schedule-faults-value">
            {review.data.faults.totalPoints}{" "}
            <small>{t("schedule.faults.of_max", { max: review.data.faults.scaleMax })}</small>
          </span>
          {review.data.faults.cleanWeekStreak > 0 ? (
            <span className="schedule-pill">
              {t(
                review.data.faults.cleanWeekStreak === 1
                  ? "schedule.faults.clean_weeks_one"
                  : "schedule.faults.clean_weeks_other",
                { weeks: review.data.faults.cleanWeekStreak },
              )}
            </span>
          ) : null}
        </>
      )}
    </section>
  );
}

function TodayPanel(props: ScheduleViewProps) {
  const { locale, today, settings, day } = props;
  const t: T = (k, p) => translate(locale, k, p);
  // The clock and the time zone are not known yet: nothing of the day can be shown.
  if (today === "") {
    return (
      <div className="schedule-panel" role="tabpanel">
        <ScreenState locale={locale} kind="loading" keys={stateKeys("schedule")} />
      </div>
    );
  }
  const keys = stateKeys("schedule", { empty: "schedule.empty" });
  const dayKeys = stateKeys("schedule", { empty: "schedule.day_off_empty" });
  const blocks = day.status === "ready" ? day.data.blocks : [];
  const followed = blocks.find((b) => b.id === props.selectedId) ?? defaultBlock(blocks);
  const lunar = lunarTitle(locale, today);

  return (
    <div className="schedule-panel" role="tabpanel" aria-label={t(TAB_KEY.today)}>
      <DayStrip {...props} />
      <div className="schedule-today">
        <section className="schedule-card schedule-daycard">
          <span className="schedule-card-title">
            {dayTitle(locale, today)}
            {lunar ? ` · ${lunar}` : ""}
          </span>
          {day.status === "loading" ? (
            <ScreenState locale={locale} kind="loading" keys={keys} />
          ) : day.status === "error" ? (
            <ScreenState locale={locale} kind="error" keys={keys} onRetry={props.onRetryDay} />
          ) : blocks.length === 0 ? (
            day.data.dayOff ? (
              <ScreenState locale={locale} kind="empty" keys={dayKeys} />
            ) : (
              <ScreenState locale={locale} kind="empty" keys={keys} />
            )
          ) : (
            <ScrollArea label={t("schedule.day_list")} maxHeight="min(760px, 85vh)">
              <div className="schedule-rows">
                {blocks.map((b) => {
                  const state = b.occurrence.state;
                  return (
                    <div
                      key={b.id}
                      className="schedule-row"
                      data-kind={blockKind(state)}
                      data-state={state}
                    >
                      <span className="schedule-row-time">{b.start}</span>
                      <div className="schedule-row-body">
                        <span className="schedule-row-text">
                          <span className="schedule-row-title">{b.name}</span>
                          <span className="schedule-row-note">
                            {text(t, blockNote(b, settings.timeZone))}
                          </span>
                        </span>
                        <span className="schedule-row-chip">{t(chipKey(state))}</span>
                        <button
                          type="button"
                          className="schedule-row-details"
                          data-block={b.id}
                          aria-pressed={followed?.id === b.id}
                          onClick={() => props.onSelect(b.id)}
                        >
                          {t("schedule.details.button")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </section>
        <div className="schedule-side">
          {followed ? (
            <>
              <HeroCard key={followed.id} {...props} block={followed} />
              <DetailsCard {...props} block={followed} />
            </>
          ) : null}
          <FaultsCard {...props} />
        </div>
      </div>
    </div>
  );
}

/** Presentational schedule screen: title, four tabs, calendar chips and the active tab. */
export function ScheduleView(props: ScheduleViewProps) {
  const { locale, tab } = props;
  const t: T = (k, p) => translate(locale, k, p);
  return (
    <div className="schedule">
      <div className="schedule-head">
        <h1 className="schedule-title">{t("schedule.title")}</h1>
        <div role="tablist" aria-label={t("schedule.tabs")} className="schedule-tabs">
          {SCHEDULE_TABS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className="schedule-tab"
              onClick={() => props.onTab(id)}
            >
              {t(TAB_KEY[id])}
            </button>
          ))}
        </div>
      </div>
      <div className="schedule-links">
        <CalendarChips locale={locale} zone={props.settings.timeZone} chips={props.chips} />
        <span className="schedule-links-spacer" />
        <a className="schedule-button" href="/schedule/timetable">
          {t("schedule.open_timetable")}
        </a>
        <a className="schedule-button schedule-button-line" href="/schedule/calendar">
          {t("schedule.connect_calendars")}
        </a>
      </div>
      {tab === "today" ? <TodayPanel {...props} /> : null}
      {tab === "week" ? (
        <WeekPanel
          locale={locale}
          today={props.today}
          settings={props.settings}
          days={props.days}
          onRetry={props.onRetryDay}
        />
      ) : null}
      {tab === "month" ? (
        <MonthPanel
          locale={locale}
          today={props.today}
          settings={props.settings}
          days={props.days}
          onRetry={props.onRetryDay}
        />
      ) : null}
      {tab === "review" ? (
        <ReviewPanel
          locale={locale}
          today={props.today}
          review={props.review}
          onRetry={props.onRetryReview}
        />
      ) : null}
    </div>
  );
}
