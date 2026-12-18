/**
 * A cash withdrawal or foreign card payment read on time has no category. When its deadline passes
 * without one, it is booked to the user's `want` list, so it counts in its week, in overspend and in
 * the surplus (MW-448, spec 10 sections 5, 7 and 8). No money moves. Time is a parameter.
 */
import { SETTINGS, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { cashDeadlineHoursFromSettings } from "./bank-event-wiring";
import {
  addSpendToCycle,
  announceLateOverspends,
  endedViewOf,
  type LateSpendOptions,
} from "./late-spend";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { getCategoryBalances, type TransactionRecord } from "./transactions";
import { pickWantCategory } from "./unknown-spend";

const HOUR_MS = 3_600_000;

type Settings = Partial<Record<SettingKey, unknown>>;

/** How long a foreign card payment waits for a category: it is unknown spend until then. */
export function cardDeadlineHoursFromSettings(settings: Settings): number {
  const value = settings["budget.unknown_deadline_hours"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : SETTINGS["budget.unknown_deadline_hours"].default;
}

/** Pure: money that left as cash or by foreign card and still has no category. */
export function awaitsCategory(t: TransactionRecord): boolean {
  return (
    t.categoryId === null &&
    t.direction === "out" &&
    (t.transactionType === "cash_withdrawal" || t.transactionType === "foreign_card")
  );
}

/**
 * Pure: when such a transaction is booked without the user. It carries its deadline; one stored
 * without it counts from the purchase.
 */
export function deadlineOf(t: TransactionRecord, settings: Settings): number {
  if (t.allocationDeadlineAt) return Date.parse(t.allocationDeadlineAt);
  const hours =
    t.transactionType === "cash_withdrawal"
      ? cashDeadlineHoursFromSettings(settings)
      : cardDeadlineHoursFromSettings(settings);
  return Date.parse(t.occurredAt) + hours * HOUR_MS;
}

/** The record as seen by the cycle of `t`, when it can still take the booking. */
function cycleViewFor(
  record: SampleBudgetRecord,
  t: TransactionRecord,
): SampleBudgetRecord | undefined {
  if (t.cycleId === record.cycle.id && record.cycle.state === "running") return record;
  return endedViewOf(record, t.cycleId);
}

/** Pure: whether the current cycle still has an unknown expense waiting for its category. */
export function hasOpenUnknownExpense(record: Pick<SampleBudgetRecord, "cycle" | "anomalies">) {
  return record.anomalies.some((a) => a.cycleId === record.cycle.id && a.state === "open");
}

/**
 * Pure: whether the current cycle must wait before it closes: an open unknown expense, or money
 * waiting for a category (spec 10 section 3). Each ends at its own deadline.
 */
export function hasOpenUnknownSpend(record: SampleBudgetRecord): boolean {
  const cycleId = record.cycle.id;
  return (
    hasOpenUnknownExpense(record) ||
    record.transactions.some((t) => t.cycleId === cycleId && canBeAllocated(record, t))
  );
}

/**
 * Pure: whether the deadline can ever book `t`: it awaits a category, its cycle takes bookings and
 * has a `want` category. A `closing` cycle is not closed while one of its own does.
 */
export function canBeAllocated(record: SampleBudgetRecord, t: TransactionRecord): boolean {
  if (!awaitsCategory(t)) return false;
  return !!cycleViewFor(record, t)?.categories.some((c) => c.priority === "want");
}

/**
 * Mutates the record in one step: gives the transaction its `want` category, moves its reversals
 * with it, recomputes the closed weeks and corrects a closed surplus split, with audit records.
 * Returns false, changing nothing, when it cannot be booked (any more).
 */
export function applyDeadlineAllocation(
  record: SampleBudgetRecord,
  transactionId: string,
  options: LateSpendOptions,
  at: Date,
): boolean {
  const txn = record.transactions.find((t) => t.id === transactionId);
  if (!txn || !awaitsCategory(txn)) return false;
  const view = cycleViewFor(record, txn);
  if (!view) return false;
  const reversals = record.transactions.filter(
    (t) => t.refundOfTransactionId === txn.id && t.cycleId === txn.cycleId,
  );
  const netVnd = txn.amountVnd - reversals.reduce((sum, t) => sum + (t.restoredVnd ?? 0), 0);
  const category = pickWantCategory(view.categories, getCategoryBalances(view), netVnd);
  if (!category) return false;

  addSpendToCycle(record, view, txn, options, at, () => {
    txn.categoryId = category.id;
    txn.allocationAnnounced = false;
    for (const reversal of reversals) reversal.categoryId = category.id;
    record.audit.push({
      at: at.toISOString(),
      userId: record.userId,
      action: "transaction_allocated_by_deadline",
      detail: {
        cycleId: txn.cycleId,
        transactionId: txn.id,
        categoryId: category.id,
        amountVnd: txn.amountVnd,
        netVnd,
      },
    });
  });
  return true;
}

export interface DeadlineAllocationDeps {
  store: SampleBudgetStore;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Settings>;
}

/**
 * Books the user's due purchases, then sends what is owed: the overspends and `txn.recorded` again,
 * now with the category. A failed publish is retried by the next run.
 */
export function createDeadlineAllocation(
  deps: DeadlineAllocationDeps,
  optionsOf: (settings: Settings) => LateSpendOptions,
) {
  return async function run(userId: string, now: Date): Promise<{ booked: number }> {
    const record = await deps.store.find(userId);
    if (!record) return { booked: 0 };
    let settings: Settings | undefined;
    let booked = 0;
    for (const t of record.transactions.filter((x) => canBeAllocated(record, x))) {
      settings ??= (await deps.readSettings?.(userId)) ?? {};
      if (deadlineOf(t, settings) > now.getTime()) continue;
      const done = await deps.store.allocateByDeadline(userId, t.id, optionsOf(settings), now);
      if (done) booked += 1;
    }
    const owed =
      (await deps.store.find(userId))?.transactions.filter(
        (t) => t.allocationAnnounced === false,
      ) ?? [];
    for (const t of owed) {
      await announceLateOverspends(deps, userId, t.cycleId, now);
      // Another sender may hold one of them: stay owed until all are out.
      const held = (await deps.store.find(userId))?.overspends.some(
        (o) => o.cycleId === t.cycleId && !o.announced,
      );
      if (held) continue;
      await deps.publish({
        id: `txn-allocated-${t.id}`,
        type: "txn.recorded",
        occurredAt: t.occurredAt,
        userId,
        schemaVersion: 1,
        payload: {
          transactionId: t.id,
          cycleId: t.cycleId,
          amountVnd: t.amountVnd,
          direction: t.direction,
          transactionType: t.transactionType,
          reconciliationResult: t.reconciliationResult,
          categoryId: t.categoryId,
          bankAccountId: t.bankAccountId,
          memo: t.memo,
        },
      } as EventEnvelope);
      await deps.store.markAllocationAnnounced(userId, t.id);
    }
    return { booked };
  };
}
