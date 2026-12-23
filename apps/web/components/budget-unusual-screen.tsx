"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  outcomeText,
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
  const [zone, setZone] = useState("UTC");
  const [now, setNow] = useState(() => new Date(0));
  const [handled, setHandled] = useState<Record<string, Text>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorKeys, setErrorKeys] = useState<Record<string, string>>({});

  /** A quiet load keeps the rows on screen while the list is read again. */
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setStatus("loading");
    const res = await loadUnusual();
    if (res.status === "ready") {
      setOverview(res.overview);
      setZone(res.zone);
      setNow(new Date());
      setHandled({});
      setErrorKeys({});
    }
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(
    () => (overview ? unusualRows(overview, zone, now) : []),
    [overview, zone, now],
  );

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
      // The list is read before the message is set: loading clears the messages.
      if (res.errorKey === GAP_CHANGED) await load(true);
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
