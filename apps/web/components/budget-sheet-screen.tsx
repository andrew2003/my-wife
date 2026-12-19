"use client";

import type { CategoryWriteRequest, CycleWriteRequest } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  categoryLines,
  createWriteQueue,
  readSheet,
  sheetPageUrl,
  totals,
  writeCategory,
  writeCycle,
  type CycleKey,
  type Message,
  type PlanProblem,
  type SheetData,
  type SheetTab,
  type WriteOutcome,
} from "../lib/budget-sheet";
import type { Locale } from "../lib/i18n";
import { AccountsPanel, TransfersPanel } from "./budget-sheet-accounts-view";
import { BudgetSheetView, type BudgetSheetStatus } from "./budget-sheet-view";
import { ScreenState, stateKeys } from "./screen-state";
import { useSheetAccounts } from "./use-sheet-accounts";

/** Loads the sheet of the chosen cycle and sends each edit to the budget service. */
export function BudgetSheetScreen({
  locale,
  initialTab,
  initialCycle,
}: {
  locale: Locale;
  initialTab: SheetTab;
  initialCycle: CycleKey;
}) {
  const [tab, setTab] = useState(initialTab);
  const [cycle, setCycle] = useState(initialCycle);
  const [status, setStatus] = useState<BudgetSheetStatus>("loading");
  const [data, setData] = useState<SheetData | null>(null);
  const [current, setCurrent] = useState<{ firstDay: string; weeks: number } | null>(null);
  const [problems, setProblems] = useState<PlanProblem[] | null>(null);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [pending, setPending] = useState(0);
  const [note, setNote] = useState<Message | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  /** The latest read wins. */
  const readSeq = useRef(0);
  const selected = useRef(initialCycle);
  /** The data last read for each cycle: what a write of that cycle was made from. */
  const known = useRef<Record<CycleKey, SheetData | null>>({ current: null, next: null });

  const read = useCallback(async (which: CycleKey) => {
    const seq = ++readSeq.current;
    const { now, shown, problems: checks } = await readSheet(which);
    if (seq !== readSeq.current) return;
    if (now.status === "ready") {
      setCurrent({ firstDay: now.data.cycle.firstDay, weeks: now.data.cycle.weeks });
    }
    if (now.status === "ready") known.current.current = now.data;
    if (which === "next" && shown.status === "ready") known.current.next = shown.data;
    setData(shown.status === "ready" ? shown.data : null);
    setProblems(checks);
    setStatus(shown.status);
  }, []);

  useEffect(() => {
    void read(cycle);
  }, [read, cycle]);

  const [enqueue] = useState(() =>
    createWriteQueue({
      selected: () => selected.current,
      data: (which) => known.current[which],
      reread: read,
    }),
  );

  const show = (nextTab: SheetTab, nextCycle: CycleKey) => {
    setNote(null);
    setErrorKey(null);
    setTab(nextTab);
    if (nextCycle !== cycle) {
      setStatus("loading");
      setOpenRows(new Set());
      selected.current = nextCycle;
      setCycle(nextCycle);
    }
    window.history.replaceState(null, "", sheetPageUrl(nextTab, nextCycle));
  };

  const write = (
    field: string,
    send: (before: SheetData, which: CycleKey) => Promise<WriteOutcome>,
  ) => {
    setPending((n) => n + 1);
    void enqueue(cycle, send)
      .then((done) => {
        if (!done) return;
        // The note belongs to the cycle it was written in; a refusal is always shown.
        setNote(done.shown ? done.outcome.note : null);
        setErrorKey(done.outcome.errorKey);
        setRevisions((prev) => ({ ...prev, [field]: (prev[field] ?? 0) + 1 }));
      })
      .finally(() => setPending((n) => n - 1));
  };

  const onCycleWrite = (req: CycleWriteRequest, field: string) =>
    write(field, (before, which) => writeCycle(req, which, before.cycle));

  const onCategoryWrite = (req: CategoryWriteRequest, field: string) =>
    write(field, async (before, which) => {
      const outcome = await writeCategory(req, which, {
        totalVnd: totals(before).totalVnd,
        rows: categoryLines(before),
        locale,
      });
      // A new row starts open.
      const added = outcome.addedId;
      if (added) setOpenRows((prev) => new Set(prev).add(added));
      return outcome;
    });

  const accounts = useSheetAccounts({
    locale,
    cycle,
    tab,
    sheet: data,
    write,
    openRows,
    setOpenRows,
    setErrorKey,
    setNote,
  });

  const accountsPanel = () => {
    if (!data) return null;
    if (!accounts.data) {
      return (
        <ScreenState
          locale={locale}
          kind={accounts.status === "error" ? "error" : "loading"}
          keys={stateKeys("budget.sheet")}
          onRetry={accounts.onRetry}
          height="24rem"
        />
      );
    }
    const list = accounts.data;
    return tab === "transfers" ? (
      <TransfersPanel
        locale={locale}
        sheet={data}
        cycle={cycle}
        accounts={list.accounts}
        rows={list.funding}
        hidden={accounts.hidden}
        onToggleQr={accounts.onToggleQr}
      />
    ) : (
      <AccountsPanel
        locale={locale}
        sheet={data}
        accounts={list.accounts}
        settings={list.settings}
        address={list.address}
        memos={list.funding}
        drafts={accounts.drafts}
        edits={accounts.edits}
        openRows={openRows}
        busy={pending > 0}
        onToggle={accounts.onToggle}
        onField={accounts.onField}
        onDelete={accounts.onDelete}
        onTest={accounts.onTest}
        onAdd={accounts.onAdd}
      />
    );
  };
  const panel = accountsPanel();

  return (
    <BudgetSheetView
      panels={{ accounts: panel, transfers: panel }}
      locale={locale}
      status={status}
      tab={tab}
      cycle={cycle}
      current={current}
      data={data}
      problems={problems}
      openRows={openRows}
      revisions={revisions}
      busy={pending > 0}
      note={note}
      errorKey={errorKey}
      onTab={(next) => show(next, cycle)}
      onCycle={(next) => show(tab, next)}
      onToggleRow={(id) =>
        setOpenRows((prev) => {
          const next = new Set(prev);
          if (!next.delete(id)) next.add(id);
          return next;
        })
      }
      onCycleWrite={onCycleWrite}
      onCategoryWrite={onCategoryWrite}
      onRetry={() => {
        setStatus("loading");
        void read(cycle);
      }}
    />
  );
}
