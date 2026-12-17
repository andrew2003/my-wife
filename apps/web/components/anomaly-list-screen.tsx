"use client";

import type { AnomalyView } from "@my-wife/contracts";
import { useCallback, useEffect, useState } from "react";
import { loadAnomalies } from "../lib/budget-overview";
import type { Locale } from "../lib/i18n";
import { AnomalyListView, type AnomalyListStatus } from "./anomaly-list-view";

/** Loads the open anomalies, whatever the state of the cycle. */
export function AnomalyListScreen({ locale }: { locale: Locale }) {
  const [status, setStatus] = useState<AnomalyListStatus>("loading");
  const [anomalies, setAnomalies] = useState<AnomalyView[]>([]);

  const load = useCallback(async () => {
    setStatus("loading");
    const res = await loadAnomalies();
    if (res.status === "ready") setAnomalies(res.anomalies);
    setStatus(res.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <AnomalyListView
      locale={locale}
      status={status}
      anomalies={anomalies}
      onRetry={() => void load()}
    />
  );
}
