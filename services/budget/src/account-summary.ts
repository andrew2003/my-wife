import type { BudgetCategory, BudgetSheetAccountRow } from "@my-wife/contracts";

type ManagedCategory = Pick<BudgetCategory, "id" | "name" | "bankAccountId" | "cycleLimitVnd">;

/**
 * Pure: the categories an account manages and its amount per cycle, the integer VND sum of their
 * cycle limits. An account without a category has an empty list and 0.
 */
export function summarizeAccountCategories(
  accountId: string,
  categories: readonly ManagedCategory[],
): Pick<BudgetSheetAccountRow, "categories" | "cycleAmountVnd"> {
  const held = categories.filter((c) => c.bankAccountId === accountId);
  return {
    categories: held.map(({ id, name }) => ({ id, name })),
    cycleAmountVnd: held.reduce((sum, c) => sum + c.cycleLimitVnd, 0),
  };
}
