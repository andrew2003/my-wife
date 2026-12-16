import type { PenaltyStore } from "@my-wife/rules";

const DAY_MS = 86_400_000;
/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 3_600_000;
/** What the `Budget` artboard shows on its penalty tile. */
export const DEMO_PENALTY_VND = 50_000;

/**
 * The due date of the demo penalty: seven days after the Monday (UTC, as `budget` counts weeks)
 * of the week of `now`, which is 30 November on the canvas clock. The Home action item uses it too.
 */
export function demoPenaltyDueDate(now: Date): string {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const monday = midnight - ((now.getUTCDay() + 6) % 7) * DAY_MS;
  return new Date(monday + 7 * DAY_MS).toISOString().slice(0, 10);
}

/** The last second of the due day, local time, as the ledger and the action item carry it. */
export function demoPenaltyDueAt(now: Date): string {
  return new Date(
    Date.parse(demoPenaltyDueDate(now)) + DAY_MS - ZONE_OFFSET_MS - 1_000,
  ).toISOString();
}

/** Puts one due penalty in the ledger; a repeat in the same week changes nothing. */
export function seedDemoPenalty(deps: { store: PenaltyStore; userId: string; now: Date }): void {
  const dueDate = demoPenaltyDueDate(deps.now);
  const id = `demo-penalty-${dueDate}`;
  const at = deps.now.toISOString();
  const audit = {
    id: `${id}-created`,
    penaltyId: id,
    action: "penalty.created" as const,
    at,
    detail: { amountVnd: DEMO_PENALTY_VND, dueDate },
  };
  deps.store.insertOnce(
    deps.userId,
    {
      id,
      source: "monitoring",
      amountVnd: DEMO_PENALTY_VND,
      status: "due",
      dueDate: demoPenaltyDueAt(deps.now),
      transferCode: "MW-PH-DEMO",
      sourceKey: id,
      auditRefs: [audit.id],
      issuedAt: at,
      contractId: null,
    },
    audit,
  );
}
