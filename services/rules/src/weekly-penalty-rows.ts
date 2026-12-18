import type { WeeklyPenaltyRow } from "@my-wife/contracts";
import { countsTowardWeek, type FaultLedgerEntry } from "./fault";
import type { PenaltyAuditRecord, PenaltyLedgerEntry } from "./penalty";
import type { PenaltyDebtRecord } from "./penalty-source";
import type { WeeklyPenaltyRecord } from "./weekly-fault-penalty";

export type WeeklyPenaltyRowsInput = {
  records: readonly WeeklyPenaltyRecord[];
  penalties: readonly PenaltyLedgerEntry[];
  audits: readonly PenaltyAuditRecord[];
  debts: readonly PenaltyDebtRecord[];
  faults: readonly FaultLedgerEntry[];
  /** Category names by id (ADR 0112); an id missing here is named null. */
  categoryNames?: Readonly<Record<string, string>>;
};

/**
 * Pure: the points of the highest tier a week reached, using the tiers stored with the week so a
 * later settings change never rewrites it. Null below the first tier.
 */
export function tierReached(
  points: number,
  thresholds: readonly { points: number; amountVnd: number }[],
): number | null {
  let best: number | null = null;
  for (const t of thresholds) {
    if (points >= t.points && (best === null || t.points > best)) best = t.points;
  }
  return best;
}

/**
 * Pure: one row per stored week result, newest week first. A week that issued nothing has no
 * ledger entry and the status `none`. The waived count is the final faults of the week that do
 * not count toward it (waived by the system, accepted or otherwise cancelled).
 */
export function buildWeeklyPenaltyRows(input: WeeklyPenaltyRowsInput): WeeklyPenaltyRow[] {
  const entryById = new Map(input.penalties.map((p) => [p.id, p]));
  const paidAtById = new Map<string, string>();
  for (const a of input.audits) {
    if (a.action === "penalty.paid" && !paidAtById.has(a.penaltyId)) {
      paidAtById.set(a.penaltyId, a.at);
    }
  }
  const waivedByWeek = new Map<string, number>();
  for (const f of input.faults) {
    if (f.status !== "final" || countsTowardWeek(f) || !f.weekFirstDay) continue;
    waivedByWeek.set(f.weekFirstDay, (waivedByWeek.get(f.weekFirstDay) ?? 0) + 1);
  }
  return [...input.records]
    .sort((a, b) => b.firstDay.localeCompare(a.firstDay))
    .map((r) => {
      const entry = r.penaltyId ? entryById.get(r.penaltyId) : undefined;
      const sums = new Map<string, number>();
      for (const d of input.debts) {
        if (!entry || d.penaltyId !== entry.id) continue;
        for (const x of d.deductions)
          sums.set(x.categoryId, (sums.get(x.categoryId) ?? 0) + x.amountVnd);
      }
      const paid = entry?.status === "paid";
      return {
        weekId: r.weekId,
        firstDay: r.firstDay,
        points: r.points,
        tierPoints: tierReached(r.points, r.thresholds),
        waivedCount: waivedByWeek.get(r.firstDay) ?? 0,
        issuedVnd: r.issuedVnd,
        status: entry ? entry.status : "none",
        penaltyId: entry?.id ?? null,
        transferCode: entry?.transferCode ?? null,
        dueDate: entry?.dueDate ?? null,
        deductions: [...sums].map(([categoryId, amountVnd]) => ({
          categoryId,
          categoryName: input.categoryNames?.[categoryId] ?? null,
          amountVnd,
        })),
        paidAt: paid ? (paidAtById.get(entry.id) ?? null) : null,
        matchedReceiptId: paid ? (entry.paymentTransactionId ?? null) : null,
      };
    });
}
