/**
 * Makes the signed next-cycle draft the current cycle (spec 10 section 3). What belongs to the
 * closed cycle is moved to `pastCycles`; what is keyed by a cycle or category id stays in place.
 * No booked transaction, funding, overspend or penalty debt is changed.
 */
import type { SampleBudgetRecord } from "./onboarding";

/** A closed cycle with its plan, kept so its history reads the same after the next one began. */
export type PastCycle = Pick<
  SampleBudgetRecord,
  "cycle" | "categories" | "plan" | "plannedItems" | "publishedPlanWeeks"
>;

/** The categories of the current cycle and of every earlier one; ids are unique per cycle. */
export function everyCycleCategory(
  record: Pick<SampleBudgetRecord, "categories" | "pastCycles">,
): SampleBudgetRecord["categories"] {
  return [...record.categories, ...(record.pastCycles ?? []).flatMap((p) => p.categories)];
}

/**
 * Mutates the record: the draft becomes the current cycle in `awaiting_funds`. Returns false,
 * changing nothing, unless `cycleId` is the unapproved next draft and the current cycle is
 * `closed`. Time is a parameter.
 */
export function promoteNextDraft(
  record: SampleBudgetRecord,
  cycleId: string,
  commitmentId: string,
  at: Date,
): boolean {
  const { cycle, nextDraft } = record;
  if (!nextDraft || nextDraft.cycle.id !== cycleId) return false;
  if (cycle.state !== "closed" || nextDraft.cycle.state !== "draft") return false;
  const audit = (
    action: "cycle_became_current" | "cycle_approved" | "debt_category_moved",
    detail: Record<string, string | number>,
  ) => record.audit.push({ at: at.toISOString(), userId: record.userId, action, detail });

  const previous = record.categories;
  (record.pastCycles ??= []).push({
    cycle,
    categories: previous,
    ...(record.plan ? { plan: record.plan } : {}),
    plannedItems: record.plannedItems,
    publishedPlanWeeks: record.publishedPlanWeeks,
  });
  record.previousCycle = {
    id: cycle.id,
    state: "closed",
    categories: previous.map(({ id, shortCode }) => ({ id, shortCode })),
  };
  record.cycle = { ...nextDraft.cycle, state: "awaiting_funds", commitmentId };
  record.categories = nextDraft.categories;
  if (nextDraft.plan) record.plan = nextDraft.plan;
  else delete record.plan;
  record.plannedItems = [];
  record.publishedPlanWeeks = [];
  record.fundsAnnounced = false;
  record.openedAnnounced = false;
  if (!nextDraft.announced) {
    record.unpublishedDraft = { cycleId, sequence: nextDraft.cycle.sequence };
  }
  delete record.nextDraft;
  audit("cycle_became_current", {
    cycleId,
    previousCycleId: cycle.id,
    sequence: record.cycle.sequence,
  });
  audit("cycle_approved", { cycleId, commitmentId });

  // A debt outlives its cycle: its funding category follows the short code. Without one in the
  // new cycle it has none, and a write-off picks by the usual rules.
  for (const debt of record.debts) {
    const open = debt.state === "open" || debt.state === "partially_settled";
    const from = previous.find((c) => c.id === debt.fundingCategoryId);
    if (!open || !from) continue;
    const to = record.categories.find((c) => c.shortCode === from.shortCode)?.id ?? null;
    debt.fundingCategoryId = to;
    audit("debt_category_moved", {
      debtId: debt.id,
      fromCategoryId: from.id,
      toCategoryId: to ?? "",
    });
  }
  return true;
}
