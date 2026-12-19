import type { BudgetCycleReadResponse } from "@my-wife/contracts";
import type { SampleBudgetRecord } from "./onboarding";
import { netSpentWhere } from "./overspend";

type CycleReadData = Extract<BudgetCycleReadResponse, { ok: true }>["data"];

/**
 * Pure: one cycle of the record, the one in force or an earlier one kept in `pastCycles`, with the
 * spending of the whole cycle per category, net of refunds. An earlier cycle is read with its own
 * categories, so its figures never mix with a later one. Undefined when the user has no such
 * cycle. Integer VND.
 */
export function buildCycleRead(
  record: SampleBudgetRecord,
  cycleId: string,
): CycleReadData | undefined {
  // The next draft is read too: `rules` records its length when it is signed.
  const view: Pick<SampleBudgetRecord, "cycle" | "categories" | "transactions"> | undefined =
    record.cycle.id === cycleId
      ? record
      : [...(record.pastCycles ?? []), ...(record.nextDraft ? [record.nextDraft] : [])]
          .filter((other) => other.cycle.id === cycleId)
          .map((other) => ({ ...other, transactions: record.transactions }))[0];
  if (!view) return undefined;
  return {
    cycle: view.cycle,
    categories: view.categories.map((category) => {
      const cycleSpentVnd = netSpentWhere(view, category.id, () => true);
      return { category, cycleSpentVnd, cycleRemainingVnd: category.cycleLimitVnd - cycleSpentVnd };
    }),
  };
}
