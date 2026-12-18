"use client";

import { useCallback, useEffect, useState } from "react";
import {
  exportPeriod,
  exportUrls,
  historyRows,
  loadHistory,
  loadPeriodExports,
  type HistoryItems,
  type HistoryMode,
  type HistoryRow,
} from "../lib/budget-history";
import { loadOverview } from "../lib/budget-overview";
import type { Locale } from "../lib/i18n";
import { loadSheetsLink, type SheetsLink } from "../lib/timetable";
import { BudgetHistoryView, type BudgetHistoryViewProps } from "./budget-history-view";

/** Loads the closed periods of a mode, their exports and the Google link; exports on request. */
export function BudgetHistoryScreen({
  locale,
  mode,
  onMode,
}: {
  locale: Locale;
  mode: HistoryMode;
  onMode: (mode: HistoryMode) => void;
}) {
  const [status, setStatus] = useState<BudgetHistoryViewProps["status"]>("loading");
  const [items, setItems] = useState<HistoryItems>([]);
  const [currentCycleId, setCurrentCycleId] = useState<string | null>(null);
  const [exports, setExports] = useState<Record<string, string>>({});
  const [link, setLink] = useState<SheetsLink>("unknown");
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setStatus("loading");
    setErrorKey(null);
    const [history, overview, periods, sheets] = await Promise.all([
      loadHistory(mode),
      loadOverview(),
      loadPeriodExports(),
      loadSheetsLink(),
    ]);
    setCurrentCycleId(overview.status === "ready" ? overview.overview.cycle.id : null);
    setExports(exportUrls(periods));
    setLink(sheets);
    if (history.status === "ready") setItems(history.items);
    setStatus(history.status);
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, request: Parameters<typeof exportPeriod>[0]) => {
    setBusyKey(key);
    setErrorKey(null);
    const res = await exportPeriod(request);
    if (!res.ok) setErrorKey(res.errorKey);
    // Either way the server is the truth: read the exported periods again.
    setExports(exportUrls(await loadPeriodExports()));
    setBusyKey(null);
  };

  const rows = historyRows(mode, items, currentCycleId);
  const onExport = (row: HistoryRow) =>
    void run(
      row.key,
      row.weekIndex === null
        ? { mode: "cycle", cycleId: row.cycleId }
        : { mode: "week", cycleId: row.cycleId, weekIndex: row.weekIndex },
    );

  return (
    <BudgetHistoryView
      locale={locale}
      status={status}
      mode={mode}
      rows={status === "ready" ? rows : []}
      exports={exports}
      link={link}
      openKeys={openKeys}
      busyKey={busyKey}
      errorKey={errorKey}
      onMode={onMode}
      onRetry={() => void load()}
      onToggle={(key) =>
        setOpenKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
      }
      onExport={onExport}
      onExportAll={() => void run("all", { mode })}
    />
  );
}
