import type { SampleBudgetRecord } from "./onboarding";

type Categories = SampleBudgetRecord["categories"];

/**
 * Pure: the first ancestor of every category id, over cycles oldest first. A copy records it, so
 * an edited short code keeps the link. Cycles copied before that are linked by short code.
 */
function originsOf(cycles: readonly Categories[]): Map<string, string> {
  const origins = new Map<string, string>();
  let previous: Categories = [];
  for (const categories of cycles) {
    const recorded = categories.some((c) => c.originId);
    for (const c of categories) {
      const byCode = recorded ? undefined : previous.find((p) => p.shortCode === c.shortCode);
      const from = c.originId ?? byCode?.id;
      origins.set(c.id, from ? (origins.get(from) ?? from) : c.id);
    }
    previous = categories;
  }
  return origins;
}

/**
 * Pure: what the rule terms per cycle need from the budget: the current and drafted cycle, the
 * origin of every category id (ids are new in each cycle) and the default unlock date.
 */
export function ruleContextOf(record: SampleBudgetRecord | undefined) {
  if (!record) return { current: null, next: null, categoryOrigins: {} };
  const { cycle, categories, nextDraft, penaltySavingsUnlock } = record;
  const origins = originsOf([
    ...(record.pastCycles ?? []).map((p) => p.categories),
    categories,
    nextDraft?.categories ?? [],
  ]);
  const ref = (of: typeof cycle, list: Categories) => ({
    cycleId: of.id,
    sequence: of.sequence,
    wants: list
      .filter((c) => c.priority === "want")
      .sort(
        (a, b) =>
          (a.wantOrder ?? Number.MAX_SAFE_INTEGER) - (b.wantOrder ?? Number.MAX_SAFE_INTEGER),
      )
      .map((c) => ({ id: c.id, originId: origins.get(c.id)! })),
  });
  return {
    current: ref(cycle, categories),
    next: nextDraft ? ref(nextDraft.cycle, nextDraft.categories) : null,
    categoryOrigins: Object.fromEntries(origins),
    ...(penaltySavingsUnlock ? { penaltySavingsUnlock } : {}),
  };
}
