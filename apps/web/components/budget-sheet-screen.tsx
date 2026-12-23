"use client";

import type { CategoryWriteRequest, CycleWriteRequest } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  categoryLines,
  createWriteQueue,
  keepsSheet,
  messagesAfter,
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
import { RulesPanel, SignBox } from "./budget-sheet-rules-view";
import { BudgetSheetView, type BudgetSheetStatus } from "./budget-sheet-view";
import { ScreenState, stateKeys } from "./screen-state";
import { useSheetAccounts } from "./use-sheet-accounts";
import { useSheetRules } from "./use-sheet-rules";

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

  /** Reads under way that are not in the background. */
  const reading = useRef(0);
  /** The sheet the last background read showed. */
  const fromBackground = useRef<SheetData | null>(null);

  const read = useCallback(async (which: CycleKey, background = false) => {
    // A background read never takes over from another read, before or after it starts.
    if (background && reading.current > 0) return;
    const seq = background ? readSeq.current : ++readSeq.current;
    if (!background) reading.current++;
    const { now, shown, problems: checks } = await readSheet(which);
    if (!background) reading.current--;
    if (seq !== readSeq.current || keepsSheet(background, known.current[which], shown)) return;
    if (background && shown.status === "ready") fromBackground.current = shown.data;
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
    rules.reset(nextCycle);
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
    return enqueue(cycle, send)
      .then((done) => {
        if (!done) return;
        const messages = messagesAfter(done);
        if (messages) {
          setNote(messages.note);
          setErrorKey(messages.errorKey);
        }
        setRevisions((prev) => ({ ...prev, [field]: (prev[field] ?? 0) + 1 }));
      })
      .finally(() => setPending((n) => n - 1));
  };

  /** While a cycle loads, `data` is still the other one's, so nothing is read for it yet. */
  const readySheet = status === "ready" ? data : null;

  const rules = useSheetRules({ cycle, tab, sheet: readySheet, write });

  const onCycleWrite = (req: CycleWriteRequest, field: string) =>
    void write(field, (before, which) => writeCycle(req, which, before.cycle));

  const onCategoryWrite = (req: CategoryWriteRequest, field: string) =>
    void write(field, async (before, which) => {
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
    sheet: readySheet,
    reread: read,
    background: data !== null && data === fromBackground.current,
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

  const [focusAccount, setFocusAccount] = useState<string | null>(null);
  const accountsReady = accounts.status === "ready";
  useEffect(() => {
    if (tab !== "accounts" || !focusAccount || !accountsReady) return;
    document.getElementById(`bsheet-account-${focusAccount}`)?.scrollIntoView({ block: "nearest" });
    setFocusAccount(null);
  }, [tab, focusAccount, accountsReady]);

  const rulesPanel = () => {
    if (!data) return null;
    if (!rules.view) {
      return (
        <ScreenState
          locale={locale}
          kind={rules.view === null ? "error" : "loading"}
          keys={stateKeys("budget.sheet")}
          onRetry={rules.onRetry}
          height="24rem"
        />
      );
    }
    return (
      <RulesPanel
        locale={locale}
        cycle={cycle}
        view={rules.view}
        categories={categoryLines(data)}
        open={rules.open}
        busy={pending > 0}
        unlockMode={rules.unlockMode}
        revisions={revisions}
        fieldError={rules.fieldError}
        points={rules.points}
        preview={rules.preview}
        onToggle={rules.onToggle}
        onEditNext={() => show("rules", "next")}
        onChange={rules.onChange}
        onUnlockMode={rules.onUnlockMode}
        onPoints={rules.onPoints}
        onRetryPreview={rules.onRetryPreview}
      />
    );
  };

  const signBox =
    cycle === "next" && data ? (
      <SignBox
        locale={locale}
        signed={data.cycle.signedAt !== undefined}
        problems={problems?.length ?? null}
        busy={pending > 0}
        refusal={rules.refusal}
        accounts={data.accounts.map((a) => ({
          id: a.entityId,
          name: String(a.cells.find((c) => c.field === "name")?.value ?? ""),
        }))}
        onSign={() =>
          rules.onSign(() => {
            // The user may have moved to the other cycle while the signature was stored.
            if (selected.current !== "next") return;
            setTab("transfers");
            window.history.replaceState(null, "", sheetPageUrl("transfers", "next"));
          })
        }
        onAccount={(id) => {
          setFocusAccount(id);
          show("accounts", "next");
        }}
      />
    ) : null;

  return (
    <BudgetSheetView
      panels={{ accounts: panel, rules: rulesPanel(), transfers: panel }}
      footer={signBox}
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
