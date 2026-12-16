"use client";

import type { SheetExport, Weekday } from "@my-wife/contracts";
import { translate, type Locale } from "../lib/i18n";
import { weekdayLabel, weekLabel } from "../lib/schedule-format";
import { localHm, weekDaysOf, weekdayIndex, WEEKDAYS, type Loadable } from "../lib/schedule-screen";
import {
  byStart,
  DISPLAY_TYPES,
  formOf,
  orderedDays,
  summaryOf,
  type BlockForm,
  type DisplayType,
  type ProblemLine,
  type RowField,
  type SheetsLink,
  type SheetTab,
  type TimetableRow,
} from "../lib/timetable";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea, Tabs } from "./ui";

export interface TimetableViewProps {
  locale: Locale;
  status: "loading" | "ready" | "error";
  tab: SheetTab;
  rows: TimetableRow[];
  /** Rows added in the browser and not created yet. */
  drafts: { key: string; form: BlockForm }[];
  /** Typed values of open rows, by row id. */
  edits: Record<string, BlockForm>;
  lines: ProblemLine[];
  today: string;
  weekStartDay: Weekday;
  timeZone: string;
  monitoring: { hasCamera: boolean; supervision: string };
  dayOffs: Loadable<string[]>;
  link: SheetsLink;
  lastExport: SheetExport | null;
  exportError: "not_linked" | "failed" | null;
  /** Key of the row or date with a request in flight, or "export". */
  busy: string | null;
  saveFailed: boolean;
  dayFailed: boolean;
  onTab: (tab: SheetTab) => void;
  onRetry: () => void;
  onEdit: (id: string) => void;
  onChange: (key: string, form: BlockForm) => void;
  onLock: (key: string) => void;
  onDelete: (key: string) => void;
  onCancelPending: (id: string) => void;
  onAdd: () => void;
  onFocusField: (elementId: string) => void;
  onDayOff: (date: string, off: boolean) => void;
  onExport: () => void;
}

const fieldId = (rowKey: string, field: RowField) => `tt-${rowKey}-${field}`;
const COLUMNS = ["start", "end", "name", "type", "monitoring", "repeats"] as const;

type Translate = (key: string, params?: Record<string, string | number>) => string;
const translator =
  (locale: Locale): Translate =>
  (key, params) =>
    translate(locale, key, params);

/** `key` for any number, `key_one` for exactly one. */
const counted = (t: Translate, key: string, count: number) =>
  t(count === 1 ? `${key}_one` : key, { count });

const dayName = (t: Translate, day: Weekday) => t(`calendar.weekday.${day.slice(0, 3)}`);

function monitoringLabel(t: Translate, props: TimetableViewProps, monitored: boolean): string {
  if (!monitored) return t("schedule.monitoring.none");
  const { hasCamera, supervision } = props.monitoring;
  return t(
    hasCamera && supervision === "full"
      ? "schedule.monitoring.camera_on_device"
      : "schedule.monitoring.without_camera",
  );
}

function Problems({ props }: { props: TimetableViewProps }) {
  const t = translator(props.locale);
  const { lines } = props;
  const text = (line: ProblemLine) =>
    t(line.key, {
      name: line.name?.trim() || t("timetable.unnamed"),
      other: line.other || t("timetable.unnamed"),
      days: (line.days ?? []).map((d) => dayName(t, d)).join(", "),
    });
  return (
    <section
      role="status"
      className="timetable-problems"
      data-valid={lines.length === 0 ? "true" : "false"}
    >
      <span className="timetable-problems-title">
        {lines.length === 0
          ? t("timetable.problems.valid")
          : counted(t, "timetable.problems.count", lines.length)}
      </span>
      <ScrollArea
        label={t("timetable.problems.list_label")}
        maxHeight="130px"
        className="timetable-problems-list"
      >
        {lines.map((line, i) => (
          <button
            key={`${line.rowKey}-${line.key}-${i}`}
            type="button"
            className="timetable-problem"
            aria-controls={fieldId(line.rowKey, line.field)}
            onClick={() => props.onFocusField(fieldId(line.rowKey, line.field))}
          >
            {text(line)}
          </button>
        ))}
      </ScrollArea>
    </section>
  );
}

function ExportCard({ props }: { props: TimetableViewProps }) {
  const t = translator(props.locale);
  const { lastExport, link, exportError } = props;
  const blocked = props.lines.length > 0;
  const unlinked = link === "not_linked";
  const notLinked = (
    <>
      {t("timetable.export.not_linked")}{" "}
      <a className="timetable-link" href="/schedule/calendar">
        {t("timetable.export.not_linked_link")}
      </a>
    </>
  );
  const note = unlinked
    ? notLinked
    : blocked
      ? t("timetable.export.note_blocked")
      : lastExport
        ? t("timetable.export.note_done", {
            time: localHm(lastExport.exportedAt, props.timeZone),
          })
        : t("timetable.export.note");
  const disabled = blocked || unlinked;
  return (
    <section className="timetable-card timetable-export">
      <span className="timetable-export-text">
        <span className="timetable-export-title">{t("timetable.export.title")}</span>
        <span className="timetable-note">{note}</span>
        {exportError && !unlinked ? (
          <span role="alert" className="timetable-alert">
            {exportError === "not_linked" ? notLinked : t("timetable.export.failed")}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        className="timetable-button timetable-export-button"
        disabled={disabled || props.busy === "export"}
        onClick={props.onExport}
      >
        {t(lastExport && !disabled ? "timetable.export.again" : "timetable.export.button")}
      </button>
      {lastExport ? (
        <a className="timetable-open" href={lastExport.url} target="_blank" rel="noreferrer">
          {t("timetable.export.open")}
        </a>
      ) : null}
    </section>
  );
}

function PendingLine({ props, row }: { props: TimetableViewProps; row: TimetableRow }) {
  const t = translator(props.locale);
  const pending = row.pendingChange;
  if (!pending) return null;
  const day = pending.effectiveDate;
  const date = `${weekdayLabel(props.locale, day)} ${day.slice(8)}/${day.slice(5, 7)}`;
  return (
    <div className="timetable-pending">
      <span>
        {pending.removal
          ? t("timetable.pending.removal", { date })
          : t("timetable.pending.change", {
              date,
              start: pending.start,
              end: pending.end,
              monitoring: monitoringLabel(t, props, pending.monitored),
            })}
      </span>
      <button
        type="button"
        className="timetable-button timetable-button-line"
        disabled={props.busy === row.id}
        onClick={() => props.onCancelPending(row.id)}
      >
        {t("timetable.pending.cancel")}
      </button>
    </div>
  );
}

function BlockRow({
  props,
  rowKey,
  form,
  row,
}: {
  props: TimetableViewProps;
  rowKey: string;
  form: BlockForm;
  /** The stored row; absent for a draft. */
  row?: TimetableRow;
}) {
  const t = translator(props.locale);
  const locked = row?.locked ?? false;
  const busy = props.busy === rowKey;
  const set = (patch: Partial<BlockForm>) => props.onChange(rowKey, { ...form, ...patch });
  const toggleDay = (day: Weekday) =>
    set({
      repeatDays: form.repeatDays.includes(day)
        ? form.repeatDays.filter((d) => d !== day)
        : orderedDays([...form.repeatDays, day], "monday"),
    });
  return (
    <div className="timetable-row">
      <div className="timetable-grid">
        {(["start", "end"] as const).map((field) => (
          <input
            key={field}
            id={fieldId(rowKey, field)}
            className="timetable-input"
            type="time"
            aria-label={t(`timetable.aria.${field}`)}
            disabled={locked}
            value={form[field]}
            onChange={(e) => set({ [field]: e.target.value })}
          />
        ))}
        <input
          id={fieldId(rowKey, "name")}
          className="timetable-input"
          type="text"
          aria-label={t("timetable.col.name")}
          disabled={locked}
          value={form.name}
          onChange={(e) => set({ name: e.target.value })}
        />
        <select
          className="timetable-input"
          aria-label={t("timetable.aria.type")}
          disabled={locked}
          value={form.displayType}
          onChange={(e) => set({ displayType: e.target.value as DisplayType })}
        >
          {DISPLAY_TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`timetable.type.${type}`)}
            </option>
          ))}
        </select>
        <select
          className="timetable-input"
          aria-label={t("timetable.col.monitoring")}
          disabled={locked}
          value={form.monitored ? "monitored" : "none"}
          onChange={(e) => set({ monitored: e.target.value === "monitored" })}
        >
          <option value="none">{monitoringLabel(t, props, false)}</option>
          <option value="monitored">{monitoringLabel(t, props, true)}</option>
        </select>
        <div role="group" aria-label={t("timetable.aria.days")} className="timetable-days">
          {orderedDays(WEEKDAYS, props.weekStartDay).map((day, i) => (
            <button
              key={day}
              id={i === 0 ? fieldId(rowKey, "repeatDays") : undefined}
              type="button"
              className="timetable-day"
              aria-pressed={form.repeatDays.includes(day)}
              disabled={locked}
              onClick={() => toggleDay(day)}
            >
              {dayName(t, day)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="timetable-button timetable-button-line timetable-lock"
          aria-pressed={!locked}
          disabled={busy}
          onClick={() => (locked ? props.onEdit(rowKey) : props.onLock(rowKey))}
        >
          {t(locked ? "timetable.row.edit" : "timetable.row.lock")}
        </button>
        <button
          type="button"
          className="timetable-button timetable-button-line timetable-delete"
          disabled={locked || busy}
          onClick={() => props.onDelete(rowKey)}
        >
          {t("timetable.row.delete")}
        </button>
      </div>
      {row ? <PendingLine props={props} row={row} /> : null}
    </div>
  );
}

function BlocksPanel({ props }: { props: TimetableViewProps }) {
  const t = translator(props.locale);
  const sum = summaryOf(props.rows);
  return (
    <>
      <span className="timetable-card-title">{t("timetable.tab.blocks")}</span>
      {props.saveFailed ? (
        <p role="alert" className="timetable-alert">
          {t("timetable.save.failed")}
        </p>
      ) : null}
      <span className="timetable-note">{t("timetable.blocks.help")}</span>
      <div className="timetable-table" tabIndex={0} aria-label={t("timetable.blocks.table_label")}>
        <div className="timetable-grid timetable-header">
          {COLUMNS.map((col) => (
            <span key={col}>{t(`timetable.col.${col}`)}</span>
          ))}
        </div>
        {/* A new block has no start yet, so it sorts first, as on the canvas. */}
        {props.drafts.map((draft) => (
          <BlockRow key={draft.key} props={props} rowKey={draft.key} form={draft.form} />
        ))}
        {props.rows.map((row) => (
          <BlockRow
            key={row.id}
            props={props}
            rowKey={row.id}
            row={row}
            form={(row.locked ? undefined : props.edits[row.id]) ?? formOf(row)}
          />
        ))}
      </div>
      {props.rows.length === 0 && props.drafts.length === 0 ? (
        <ScreenState locale={props.locale} kind="empty" keys={stateKeys("timetable.state")} />
      ) : null}
      <div className="timetable-footer">
        <button type="button" className="timetable-button" onClick={props.onAdd}>
          {t("timetable.add")}
        </button>
        <span className="timetable-note">
          {t("timetable.summary", {
            blocks: counted(t, "timetable.summary.blocks", sum.blocks),
            monitored: counted(t, "timetable.summary.monitored", sum.monitored),
            hours: sum.hours,
            minutes: sum.minutes,
          })}
        </span>
      </div>
    </>
  );
}

function WeekPanel({ props }: { props: TimetableViewProps }) {
  const t = translator(props.locale);
  const { dayOffs, today } = props;
  if (dayOffs.status !== "ready") {
    return (
      <ScreenState
        locale={props.locale}
        kind={dayOffs.status}
        keys={stateKeys("timetable.state")}
        onRetry={props.onRetry}
      />
    );
  }
  const rows = byStart(props.rows);
  return (
    <>
      <span className="timetable-card-title">
        {weekLabel(props.locale, today, props.weekStartDay)}
      </span>
      {props.dayFailed ? (
        <p role="alert" className="timetable-alert">
          {t("timetable.save.failed")}
        </p>
      ) : null}
      <span className="timetable-note">{t("timetable.week.help")}</span>
      <div className="timetable-week-scroll">
        <div className="timetable-week">
          {weekDaysOf(today, props.weekStartDay).map((date) => {
            const weekday = WEEKDAYS[weekdayIndex(date)] as Weekday;
            const name = weekdayLabel(props.locale, date);
            const off = dayOffs.data.includes(date);
            const past = date < today;
            const items = rows.filter((r) => r.repeatDays.includes(weekday));
            const offKey = past ? "past" : off ? "remove_off" : "set_off";
            return (
              <div key={date} className="timetable-column" data-off={off ? "true" : "false"}>
                <div className="timetable-column-head" data-today={date === today}>
                  <span className="timetable-column-name">
                    {name} {Number(date.slice(8))}
                  </span>
                  <span className="timetable-column-sum">
                    {off
                      ? t("schedule.day_off")
                      : counted(t, "timetable.week.blocks", items.length)}
                  </span>
                </div>
                <button
                  type="button"
                  className="timetable-button timetable-button-line timetable-off"
                  aria-pressed={off}
                  disabled={past || props.busy === date}
                  onClick={() => props.onDayOff(date, !off)}
                >
                  {t(`timetable.week.${offKey}`)}
                </button>
                <ScrollArea
                  label={t("timetable.week.list_label", { day: name })}
                  maxHeight="380px"
                  className="timetable-blocks"
                >
                  {items.map((item) => (
                    <div key={item.id} className="timetable-block" data-monitored={item.monitored}>
                      <span className="timetable-block-time">
                        {item.start} – {item.end}
                      </span>
                      <span className="timetable-block-name">{item.name}</span>
                      <span className="timetable-block-watch">
                        {monitoringLabel(t, props, item.monitored)}
                      </span>
                    </div>
                  ))}
                </ScrollArea>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

/** The `Timetable` artboard; state lives in the client wrapper. */
export function TimetableView(props: TimetableViewProps) {
  const t = translator(props.locale);
  return (
    <div className="timetable">
      <a className="timetable-back" href="/schedule">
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
        {t("nav.schedule")}
      </a>
      <h1 className="timetable-title">{t("timetable.title")}</h1>
      <p className="timetable-intro">{t("timetable.intro")}</p>
      {props.status !== "ready" ? (
        <ScreenState
          locale={props.locale}
          kind={props.status}
          keys={stateKeys("timetable.state")}
          onRetry={props.onRetry}
        />
      ) : (
        <>
          <Problems props={props} />
          <ExportCard props={props} />
          <div className="timetable-tabs">
            <Tabs
              label={t("timetable.tabs.label")}
              value={props.tab}
              onChange={(id) => props.onTab(id as SheetTab)}
              tabs={[
                {
                  id: "blocks",
                  label: t("timetable.tab.blocks"),
                  content: <BlocksPanel props={props} />,
                },
                {
                  id: "week",
                  label: t("timetable.tab.week"),
                  content: <WeekPanel props={props} />,
                },
              ]}
            />
          </div>
        </>
      )}
    </div>
  );
}
