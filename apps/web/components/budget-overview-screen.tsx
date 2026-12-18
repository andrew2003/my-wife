"use client";

import { SETTINGS } from "@my-wife/contracts";
import { useCallback, useEffect, useState } from "react";
import {
  answerUnknownExpense,
  budgetFacts,
  loadOverview,
  loadPenalties,
  loadTimeZone,
  parseBudgetTab,
  type BudgetTab,
  type Overview,
  type PenaltiesResult,
} from "../lib/budget-overview";
import { historyTabUrl, parseHistoryMode, type HistoryMode } from "../lib/budget-history";
import { budgetTabUrl, parseTxRange, type TxRange } from "../lib/budget-transactions";
import { clearRemarkFacts, publishRemarkFacts } from "../lib/companion-facts";
import type { Locale } from "../lib/i18n";
import type { Mode } from "../lib/theme";
import { AnomalyListScreen } from "./anomaly-list-screen";
import { BudgetHistoryScreen } from "./budget-history-screen";
import { BudgetOverviewView, type OverviewStatus } from "./budget-overview-view";
import { DebtsScreen } from "./debts-screen";
import { FaultLedgerScreen } from "./fault-ledger-screen";
import { PenaltyLedgerScreen } from "./penalty-ledger-screen";

/** Loads the overview and the due penalties; a penalty failure never hides the overview. */
export function BudgetOverviewScreen({
  locale,
  initialTab,
  initialRange,
  initialHistoryMode,
  mode,
}: {
  locale: Locale;
  initialTab?: string;
  initialRange?: string;
  initialHistoryMode?: string;
  mode?: Mode;
}) {
  const [tab, setTab] = useState<BudgetTab>(parseBudgetTab(initialTab));
  const [range, setRange] = useState<TxRange>(parseTxRange(initialRange));
  const [historyMode, setHistoryMode] = useState<HistoryMode>(parseHistoryMode(initialHistoryMode));
  const [status, setStatus] = useState<OverviewStatus>("loading");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [penalties, setPenalties] = useState<PenaltiesResult>({ status: "loading" });
  const [zone, setZone] = useState<string>(SETTINGS["calendar.time_zone"].default);
  const [now, setNow] = useState(() => new Date(0));
  const [openPickerId, setOpenPickerId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setStatus("loading");
    const [o, p, z] = await Promise.all([loadOverview(), loadPenalties(), loadTimeZone()]);
    setZone(z);
    setNow(new Date());
    if (o.status === "ready") setOverview(o.overview);
    setPenalties(p);
    setStatus(o.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A navigation to another `?tab=` keeps this component, so the tab and range follow it.
  useEffect(() => setTab(parseBudgetTab(initialTab)), [initialTab]);
  useEffect(() => setRange(parseTxRange(initialRange)), [initialRange]);
  useEffect(() => setHistoryMode(parseHistoryMode(initialHistoryMode)), [initialHistoryMode]);

  // The companion remark of this screen states the week share and the open unknown expenses.
  useEffect(() => {
    if (status === "loading") return;
    publishRemarkFacts("budget", status === "ready" && overview ? budgetFacts(overview) : null);
  }, [status, overview]);
  useEffect(() => () => clearRemarkFacts("budget"), []);

  const show = (nextTab: BudgetTab, nextRange: TxRange) => {
    setTab(nextTab);
    setRange(nextRange);
    window.history.replaceState(null, "", budgetTabUrl(nextTab, nextRange, historyMode));
  };

  const onPick = async (anomalyId: string, categoryId: string) => {
    setPendingId(anomalyId);
    setErrorKey(null);
    const res = await answerUnknownExpense(anomalyId, categoryId);
    if (!res.ok) setErrorKey(res.errorKey);
    // Either way the server is the truth; the rows on screen stay while it is read again.
    const next = await loadOverview();
    if (next.status === "ready") {
      setNow(new Date());
      setOverview(next.overview);
    }
    setOpenPickerId(null);
    setPendingId(null);
  };

  return (
    <BudgetOverviewView
      locale={locale}
      tab={tab}
      range={range}
      status={status}
      overview={overview}
      penalties={penalties}
      zone={zone}
      now={now}
      openPickerId={openPickerId}
      pendingId={pendingId}
      errorKey={errorKey}
      panels={{
        history: (
          <BudgetHistoryScreen
            locale={locale}
            mode={historyMode}
            onMode={(next) => {
              setHistoryMode(next);
              window.history.replaceState(null, "", historyTabUrl(next));
            }}
          />
        ),
        unusual: <AnomalyListScreen locale={locale} />,
        penalties: (
          <>
            <FaultLedgerScreen locale={locale} />
            <PenaltyLedgerScreen locale={locale} />
          </>
        ),
        debts: <DebtsScreen locale={locale} />,
      }}
      {...(mode ? { mode } : {})}
      onTab={(next) => show(next, range)}
      onViewAll={() => show("transactions", "day")}
      onRange={(next) => show("transactions", next)}
      onRetry={() => void load()}
      onRetryPenalties={() => {
        setPenalties({ status: "loading" });
        void loadPenalties().then(setPenalties);
      }}
      onTogglePicker={(id) => setOpenPickerId((prev) => (prev === id ? null : id))}
      onPick={(anomalyId, categoryId) => void onPick(anomalyId, categoryId)}
    />
  );
}
