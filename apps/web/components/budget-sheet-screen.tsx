"use client";

import type { CategoryWriteRequest, CycleWriteRequest } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  categoryLines,
  createWriteQueue,
  loadChecks,
  loadSheet,
  openNextSheet,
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
import { BudgetSheetView, type BudgetSheetStatus } from "./budget-sheet-view";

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
    const [now, next, checks] = await Promise.all([
      loadSheet("current"),
      which === "next" ? openNextSheet() : null,
      loadChecks(),
    ]);
    if (seq !== readSeq.current) return;
    const shown = next ?? now;
    if (now.status === "ready") {
      setCurrent({ firstDay: now.data.cycle.firstDay, weeks: now.data.cycle.weeks });
    }
    if (now.status === "ready") known.current.current = now.data;
    if (next?.status === "ready") known.current.next = next.data;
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
      });
      // A new row starts open.
      const added = outcome.addedId;
      if (added) setOpenRows((prev) => new Set(prev).add(added));
      return outcome;
    });

  return (
    <BudgetSheetView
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
