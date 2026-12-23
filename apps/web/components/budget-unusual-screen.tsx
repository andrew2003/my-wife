"use client";

import { useCallback, useEffect, useState } from "react";
import {
  outcomeText,
  refreshOpenRows,
  runCommand,
  loadUnusual,
  GAP_CHANGED,
  unusualRows,
  type RowAction,
  type Text,
  type UnusualRow,
} from "../lib/budget-unusual";
import type { Overview } from "../lib/budget-overview";
import type { Locale } from "../lib/i18n";
import { BudgetUnusualView, type BudgetUnusualViewProps } from "./budget-unusual-view";

/** Loads the open anomalies and answers them one by one; an answered row stays until a reload. */
export function BudgetUnusualScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<BudgetUnusualViewProps["status"]>("loading");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [rows, setRows] = useState<UnusualRow[]>([]);
  const [handled, setHandled] = useState<Record<string, Text>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorKeys, setErrorKeys] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setStatus("loading");
    const res = await loadUnusual();
    if (res.status === "ready") {
      setOverview(res.overview);
      setRows(unusualRows(res.overview, res.zone, new Date()));
      setHandled({});
      setErrorKeys({});
    }
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Reads the list again behind the rows on screen; a failed read leaves them as they are. */
  const refresh = async () => {
    const res = await loadUnusual();
    if (res.status === "error") return;
    const fresh = res.status === "ready" ? unusualRows(res.overview, res.zone, new Date()) : [];
    if (res.status === "ready") setOverview(res.overview);
    // Every button is disabled while one answer runs, so `handled` is current.
    setRows((shown) => refreshOpenRows(shown, fresh, handled));
  };

  const onRun = async (row: UnusualRow, action: RowAction) => {
    if (!overview) return;
    setBusyId(row.id);
    setErrorKeys((prev) => {
      const { [row.id]: _gone, ...rest } = prev;
      return rest;
    });
    const res = await runCommand(row, action.command);
    if (res.ok)
      setHandled((prev) => ({ ...prev, [row.id]: outcomeText(action.command, overview) }));
    else {
      // The new amount is on screen before the message that points to it.
      if (res.errorKey === GAP_CHANGED) await refresh();
      setErrorKeys((prev) => ({ ...prev, [row.id]: res.errorKey }));
    }
    setBusyId(null);
  };

  return (
    <BudgetUnusualView
      locale={locale}
      status={status}
      rows={rows}
      handled={handled}
      busyId={busyId}
      errorKeys={errorKeys}
      onRetry={() => void load()}
      onRun={(row, action) => void onRun(row, action)}
    />
  );
}
