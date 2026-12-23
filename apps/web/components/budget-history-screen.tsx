"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  exportPeriod,
  exportUrls,
  historyRows,
  loadHistory,
  loadPeriodExports,
  type HistoryItems,
  type HistoryMode,
  type HistoryResult,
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
  // The periods are kept with the mode they were read in: a week list is not a cycle list.
  const [loaded, setLoaded] = useState<{ mode: HistoryMode; history: HistoryResult } | null>(null);
  const request = useRef(0);
  const [currentCycleId, setCurrentCycleId] = useState<string | null>(null);
  const [exports, setExports] = useState<Record<string, string>>({});
  const [link, setLink] = useState<SheetsLink>("unknown");
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    const current = ++request.current;
    setLoaded(null);
    setErrorKey(null);
    const [history, overview, periods, sheets] = await Promise.all([
      loadHistory(mode),
      loadOverview(),
      loadPeriodExports(),
      loadSheetsLink(),
    ]);
    // A newer load has started (the mode changed): this answer is out of date.
    if (current !== request.current) return;
    setCurrentCycleId(overview.status === "ready" ? overview.overview.cycle.id : null);
    setExports(exportUrls(periods));
    setLink(sheets);
    setLoaded({ mode, history });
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

  const history = loaded?.mode === mode ? loaded.history : null;
  const status: BudgetHistoryViewProps["status"] = history?.status ?? "loading";
  const items: HistoryItems = history?.status === "ready" ? history.items : [];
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
      rows={rows}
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
