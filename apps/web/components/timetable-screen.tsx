"use client";

import { SETTINGS, type SheetExport } from "@my-wife/contracts";
import { useCallback, useEffect, useState } from "react";
import { localDayAndTime } from "../lib/dashboard";
import type { Locale } from "../lib/i18n";
import {
  loadScheduleSettings,
  weekDaysOf,
  type Loadable,
  type ScheduleSettings,
} from "../lib/schedule-screen";
import {
  byStart,
  cancelPending,
  deleteRow,
  exportSheet,
  formOf,
  loadDayOffs,
  loadLastExport,
  loadRows,
  loadSheetsLink,
  newDraft,
  openRow,
  parseSheetTab,
  problemLines,
  saveBody,
  saveRow,
  setDayOff,
  type BlockForm,
  type RowProblem,
  type SheetsLink,
  type SheetTab,
  type TimetableRow,
} from "../lib/timetable";
import { TimetableView, type TimetableViewProps } from "./timetable-view";

const DEFAULT_SETTINGS: ScheduleSettings = {
  timeZone: SETTINGS["calendar.time_zone"].default,
  weekStartDay: SETTINGS["calendar.week_start_day"].default,
  supervision: SETTINGS["monitor.supervision_level"].default,
};
const LOADING = { status: "loading" } as const;

const without = <T,>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

/** Loads the sheet's routes and sends one row, day or export action at a time. */
export function TimetableScreen({ locale, initialTab }: { locale: Locale; initialTab?: string }) {
  const [tab, setTab] = useState<SheetTab>(parseSheetTab(initialTab));
  const [status, setStatus] = useState<TimetableViewProps["status"]>("loading");
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [today, setToday] = useState("");
  const [hasCamera, setHasCamera] = useState(false);
  const [rows, setRows] = useState<TimetableRow[]>([]);
  const [drafts, setDrafts] = useState<TimetableViewProps["drafts"]>([]);
  const [draftSeq, setDraftSeq] = useState(0);
  const [edits, setEdits] = useState<Record<string, BlockForm>>({});
  /** Problems of the refused saves that are still open, by row key. */
  const [refused, setRefused] = useState<Record<string, RowProblem[]>>({});
  const [dayOffs, setDayOffs] = useState<Loadable<string[]>>(LOADING);
  const [link, setLink] = useState<SheetsLink>("unknown");
  const [lastExport, setLastExport] = useState<SheetExport | null>(null);
  const [exportError, setExportError] = useState<TimetableViewProps["exportError"]>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [dayFailed, setDayFailed] = useState(false);

  const load = useCallback(async () => {
    setStatus("loading");
    setDayOffs(LOADING);
    setHasCamera(!!navigator.mediaDevices?.getUserMedia);
    const loaded = await loadScheduleSettings();
    const day = localDayAndTime(new Date(), loaded.timeZone).day;
    const week = weekDaysOf(day, loaded.weekStartDay);
    setSettings(loaded);
    setToday(day);
    const [sheet, off, sheets, last] = await Promise.all([
      loadRows(),
      loadDayOffs(week[0] as string, week[6] as string),
      loadSheetsLink(),
      loadLastExport(),
    ]);
    setDayOffs(off);
    setLink(sheets);
    setLastExport(last);
    if (sheet.status === "ready") setRows(sheet.data);
    setStatus(sheet.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const putRow = (row: TimetableRow) =>
    setRows((all) => byStart([...all.filter((r) => r.id !== row.id), row]));

  const forget = (key: string) => {
    setEdits((all) => without(all, key));
    setRefused((all) => without(all, key));
    setDrafts((all) => all.filter((d) => d.key !== key));
  };

  /** Runs one row request; a failure shows the alert line and re-reads the stored rows. */
  const rowAction = async (key: string, run: () => Promise<boolean>) => {
    setBusy(key);
    setSaveFailed(false);
    if (!(await run())) {
      setSaveFailed(true);
      const sheet = await loadRows();
      if (sheet.status === "ready") setRows(sheet.data);
    }
    setBusy(null);
  };

  const onLock = (key: string) =>
    void rowAction(key, async () => {
      const row = rows.find((r) => r.id === key);
      const form = row ? (edits[key] ?? formOf(row)) : drafts.find((d) => d.key === key)?.form;
      if (!form) return true;
      const result = await saveRow(row ? row.id : null, saveBody(form, row));
      if (result.status === "failed") return false;
      if (result.status === "invalid") {
        setRefused((all) => ({ ...all, [key]: result.problems }));
      } else {
        forget(key);
        putRow(result.row);
      }
      return true;
    });

  const onDelete = (key: string) => {
    if (!rows.some((r) => r.id === key)) return forget(key);
    void rowAction(key, async () => {
      const result = await deleteRow(key);
      if (!result.ok) return false;
      forget(key);
      if (result.row) putRow(result.row);
      else setRows((all) => all.filter((r) => r.id !== key));
      return true;
    });
  };

  const onRow = (id: string, run: (id: string) => Promise<TimetableRow | null>) =>
    void rowAction(id, async () => {
      const row = await run(id);
      if (row) putRow(row);
      return row !== null;
    });

  const onDayOff = async (date: string, off: boolean) => {
    setBusy(date);
    setDayFailed(false);
    const dates = await setDayOff(date, off);
    if (dates) setDayOffs({ status: "ready", data: dates });
    else setDayFailed(true);
    setBusy(null);
  };

  const onExport = async () => {
    setBusy("export");
    setExportError(null);
    const result = await exportSheet();
    if (result.ok) setLastExport(result.export);
    else setExportError(result.reason);
    setBusy(null);
  };

  const formFor = (key: string) =>
    edits[key] ?? drafts.find((d) => d.key === key)?.form ?? rows.find((r) => r.id === key);
  const lines = problemLines(
    Object.entries(refused).map(([rowKey, problems]) => ({
      rowKey,
      name: formFor(rowKey)?.name ?? "",
      problems,
    })),
    rows,
    settings.weekStartDay,
  );

  return (
    <TimetableView
      locale={locale}
      status={status}
      tab={tab}
      rows={rows}
      drafts={drafts}
      edits={edits}
      lines={lines}
      today={today}
      weekStartDay={settings.weekStartDay}
      timeZone={settings.timeZone}
      monitoring={{ hasCamera, supervision: settings.supervision }}
      dayOffs={dayOffs}
      link={link}
      lastExport={lastExport}
      exportError={exportError}
      busy={busy}
      saveFailed={saveFailed}
      dayFailed={dayFailed}
      onTab={(next) => {
        setTab(next);
        window.history.replaceState(null, "", `/schedule/timetable?tab=${next}`);
      }}
      onRetry={() => void load()}
      onEdit={(id) => onRow(id, openRow)}
      onChange={(key, form) => {
        if (rows.some((r) => r.id === key)) setEdits((all) => ({ ...all, [key]: form }));
        else setDrafts((all) => all.map((d) => (d.key === key ? { key, form } : d)));
      }}
      onLock={onLock}
      onDelete={onDelete}
      onCancelPending={(id) => onRow(id, cancelPending)}
      onAdd={() => {
        setDraftSeq(draftSeq + 1);
        setDrafts([...drafts, { key: `draft-${draftSeq}`, form: newDraft() }]);
      }}
      onFocusField={(elementId) => {
        setTab("blocks");
        // The field exists only once the blocks tab is rendered.
        requestAnimationFrame(() => document.getElementById(elementId)?.focus());
      }}
      onDayOff={(date, off) => void onDayOff(date, off)}
      onExport={() => void onExport()}
    />
  );
}
