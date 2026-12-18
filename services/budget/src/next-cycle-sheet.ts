import type { SampleBudgetRecord } from "./onboarding";

/** The `cycle` query parameter of the budget sheet routes. Absent means the current cycle. */
export type SheetCycleSelector = "current" | "next";

/** Pure: parses the selector; `undefined` when the value is not one of the two. */
export function parseCycleSelector(value: unknown): SheetCycleSelector | undefined {
  if (value === undefined) return "current";
  return value === "current" || value === "next" ? value : undefined;
}

/**
 * Pure: the next cycle's draft as a record the sheet builders can read. Its cycle, categories and
 * plan are the draft's; the accounts are shared with the current cycle; the books (transactions,
 * planned items, faults, closes) are empty because nothing is booked to a draft. `undefined`
 * when no draft exists (error `budget.no_next_draft`, the state the Next cycle pill shows).
 */
export function nextDraftView(record: SampleBudgetRecord): SampleBudgetRecord | undefined {
  const draft = record.nextDraft;
  if (!draft) return undefined;
  const view: SampleBudgetRecord = {
    ...record,
    cycle: draft.cycle,
    categories: draft.categories,
    transactions: [],
    plannedItems: [],
    overspends: [],
    limitAdjustments: [],
    penaltyDebts: [],
    cycleCloses: [],
    closedWeeks: [],
  };
  if (draft.plan) view.plan = draft.plan;
  else delete view.plan;
  return view;
}

export const NO_NEXT_DRAFT = "budget.no_next_draft";
