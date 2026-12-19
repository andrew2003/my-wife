import type { SampleBudgetRecord } from "./onboarding";
import { everyCycleCategory } from "./promote-cycle";

type Categories = SampleBudgetRecord["categories"];

const wantsOf = (categories: Categories) =>
  categories
    .filter((c) => c.priority === "want")
    .sort(
      (a, b) => (a.wantOrder ?? Number.MAX_SAFE_INTEGER) - (b.wantOrder ?? Number.MAX_SAFE_INTEGER),
    )
    .map((c) => ({ id: c.id, shortCode: c.shortCode }));

/**
 * Pure: what the rule terms per cycle need from the budget: the current and drafted cycle, the
 * short code of every category id (ids are new in each cycle) and the default unlock date.
 */
export function ruleContextOf(record: SampleBudgetRecord | undefined) {
  if (!record) return { current: null, next: null, categoryCodes: {} };
  const { cycle, categories, nextDraft, penaltySavingsUnlock } = record;
  const ref = (of: typeof cycle, list: Categories) => ({
    cycleId: of.id,
    sequence: of.sequence,
    wants: wantsOf(list),
  });
  return {
    current: ref(cycle, categories),
    next: nextDraft ? ref(nextDraft.cycle, nextDraft.categories) : null,
    categoryCodes: Object.fromEntries(
      [...everyCycleCategory(record), ...(nextDraft?.categories ?? [])].map((c) => [
        c.id,
        c.shortCode,
      ]),
    ),
    ...(penaltySavingsUnlock ? { penaltySavingsUnlock } : {}),
  };
}
