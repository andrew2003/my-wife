"use client";

import type { PenaltyPreview, RuleTermsView } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  categoryLines,
  type CycleKey,
  type SheetData,
  type SheetTab,
  type WriteOutcome,
} from "../lib/budget-sheet";
import {
  DEFAULT_TRY_POINTS,
  keptRefusal,
  loadPreview,
  loadRuleTerms,
  ruleRequest,
  signCycle,
  writeRuleTerm,
  type RuleChange,
  type SignRefusal,
  type UnlockKind,
} from "../lib/budget-sheet-rules";

const nothing: WriteOutcome = { note: null, errorKey: null };

/**
 * The rule terms of the viewed cycle, the calculator and the signature. Writes go through the
 * sheet's queue, which reads the sheet and its checks again after each.
 */
export function useSheetRules(deps: {
  cycle: CycleKey;
  tab: SheetTab;
  sheet: SheetData | null;
  write: (field: string, send: (before: SheetData) => Promise<WriteOutcome>) => Promise<void>;
}) {
  const { cycle, tab, sheet, write } = deps;
  const active = tab === "rules";
  /** Undefined: not read yet; null: the read failed. */
  const [views, setViews] = useState<Partial<Record<CycleKey, RuleTermsView | null>>>({});
  /** What a queued write is composed from. */
  const stored = useRef<Partial<Record<CycleKey, RuleTermsView>>>({});
  const seq = useRef(0);
  const [open, setOpen] = useState(false);
  const [unlockMode, setUnlockMode] = useState<UnlockKind | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; key: string } | null>(null);
  const [points, setPoints] = useState(DEFAULT_TRY_POINTS);
  /** The result with what it was asked for, so it is never worded with other points. */
  const [result, setResult] = useState<{
    cycle: CycleKey;
    points: number;
    preview: PenaltyPreview | null;
  } | null>(null);
  const [previewTry, setPreviewTry] = useState(0);
  const [refusal, setRefusal] = useState<SignRefusal | null>(null);

  const keep = useCallback((which: CycleKey, view: RuleTermsView | null) => {
    if (view) stored.current[which] = view;
    setViews((prev) => ({ ...prev, [which]: view ?? prev[which] ?? null }));
  }, []);

  const reload = useCallback(
    async (which: CycleKey) => {
      const mine = ++seq.current;
      const view = await loadRuleTerms(which);
      // A later read or write holds newer terms.
      if (mine === seq.current) keep(which, view);
    },
    [keep],
  );

  // Categories and signatures change the terms, so they are read again with every new sheet.
  useEffect(() => {
    if (active && sheet) void reload(cycle);
  }, [active, cycle, sheet, reload]);

  const view = views[cycle];
  useEffect(() => {
    if (!active || !view) return;
    let stale = false;
    void loadPreview(points, cycle).then((next) => {
      if (!stale) setResult({ cycle, points, preview: next });
    });
    return () => {
      stale = true;
    };
  }, [active, cycle, points, view, previewTry]);

  const onChange = (field: string, change: RuleChange) => {
    setFieldError(null);
    void write(field, async (before) => {
      const terms = stored.current.next?.terms;
      const request = terms && ruleRequest(change, terms, categoryLines(before));
      if (!request) return { ...nothing, idle: true };
      const result = await writeRuleTerm(request);
      if (result.ok) {
        seq.current++;
        keep("next", result.view);
        if (request.term === "unlock") setUnlockMode(null);
      } else {
        setFieldError({ field, key: result.errorKey });
      }
      return nothing;
    });
  };

  /** Signs the cycle of the shown sheet; `done` runs after the sheet was read again. */
  const onSign = (done: () => void) => {
    setRefusal(null);
    let signed = false;
    void write("sign", async (before) => {
      const outcome = await signCycle(before.cycle.id);
      if (outcome.status === "signed") signed = true;
      else setRefusal(outcome);
      return nothing;
    }).then(() => {
      if (signed) done();
    });
  };

  return {
    view,
    open,
    unlockMode,
    fieldError,
    points,
    preview: result?.cycle === cycle && result.points === points ? result.preview : undefined,
    refusal,
    onToggle: () => {
      setOpen((was) => !was);
      setUnlockMode(null);
      setFieldError(null);
    },
    onUnlockMode: setUnlockMode,
    onPoints: setPoints,
    onRetryPreview: () => {
      setResult(null);
      setPreviewTry((n) => n + 1);
    },
    onRetry: () => {
      setViews((prev) => ({ ...prev, [cycle]: undefined }));
      void reload(cycle);
    },
    onChange,
    onSign,
    /** Field messages belong to their tab; the signing refusal to its cycle. */
    reset: (nextCycle: CycleKey) => {
      setFieldError(null);
      setUnlockMode(null);
      setRefusal((was) => keptRefusal(was, cycle, nextCycle));
    },
  } as const;
}
