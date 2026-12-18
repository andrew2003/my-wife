import { randomUUID } from "node:crypto";
import type { MemorySampleBudgetStore } from "@my-wife/budget";
import type { IdentityStore } from "@my-wife/identity";

const KEY = "penalty.want_deduction_order";
/** Short codes of the demo `want` categories, in the order the canvas shows: Eating out and coffee, then Entertainment. */
const WANT_ORDER_SHORT_CODES = ["AN", "GT"] as const;

/**
 * Stores `penalty.want_deduction_order` for the demo user (MW-498). The category ids are made
 * when the budget seed opens the cycle, so the order is written after that seed, from the ids it
 * made. Does nothing when the budget has no such categories or the setting already holds the
 * order, so a repeat adds no audit entry.
 */
export async function seedDemoWantDeductionOrder(deps: {
  settings: IdentityStore;
  budget: MemorySampleBudgetStore;
  userId: string;
  now: Date;
}): Promise<void> {
  const record = await deps.budget.find(deps.userId);
  if (!record) return;
  const order = WANT_ORDER_SHORT_CODES.map(
    (code) => record.categories.find((c) => c.shortCode === code)?.id,
  );
  if (order.some((id) => id === undefined)) return;
  const current = (await deps.settings.getSettingOverrides(deps.userId))[KEY];
  if (JSON.stringify(current) === JSON.stringify(order)) return;
  await deps.settings.saveSettings(deps.userId, [
    {
      key: KEY,
      value: order,
      audit: {
        id: `demo-${KEY}-${randomUUID()}`,
        userId: deps.userId,
        actorId: "demo-reset",
        key: KEY,
        before: current ?? [],
        after: order,
        at: deps.now.toISOString(),
      },
    },
  ]);
}
