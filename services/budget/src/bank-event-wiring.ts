import {
  SETTINGS,
  type BudgetCategory,
  type EventEnvelope,
  type Locale,
  type SettingKey,
} from "@my-wife/contracts";
import { BANK_FEES_SHORT_CODE, cashAllocationDeadline, classifyBankEvent } from "./bank-events";
import { askForCategory } from "./category-question";
import { t } from "./i18n";
import {
  announceLateOverspends,
  endedCycleFor,
  hasEndedCycle,
  lateSpendOptions,
} from "./late-spend";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { questionDeadlineFromSettings } from "./quiet-deadline";
import { isGapSpend, type TransactionRecord } from "./transactions";

/** The bank fees category of the cycle, or the one to create for it. */
export function bankFeesCategory(
  record: Pick<SampleBudgetRecord, "accounts">,
  categories: SampleBudgetRecord["categories"],
  paying: { id: string },
  newId: string,
  locale: Locale,
): { id: string; create?: BudgetCategory } {
  const found = categories.find((c) => c.shortCode === BANK_FEES_SHORT_CODE);
  if (found) return { id: found.id };
  const spending = record.accounts.find((a) => a.kind === "spending") ?? paying;
  const create: BudgetCategory = {
    id: newId,
    name: t("budget.category.bank_fees", locale),
    shortCode: BANK_FEES_SHORT_CODE,
    // A fund category with no limit never causes an overspend penalty: a bank fee is
    // not the user's fault.
    priority: "fund",
    kind: "variable",
    countsTowardSurplus: false,
    bankAccountId: spending.id,
    cycleLimitVnd: 0,
    wantOrder: null,
  };
  return { id: create.id, create };
}

export interface BankEventDeps {
  store: SampleBudgetStore;
  locale: Locale;
  now: () => Date;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
}

/** Deadline from the user's settings; an invalid or missing value falls back to the default. */
export function cashDeadlineHoursFromSettings(
  settings: Partial<Record<SettingKey, unknown>>,
): number {
  const value = settings["budget.cash_allocation_deadline_hours"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : SETTINGS["budget.cash_allocation_deadline_hours"].default;
}

/**
 * Handles `receipt.parsed` for cash withdrawals and bank fees (spec 10 section 5), after the
 * coded and planned rules and before the refund and transfer rules. Booked once per
 * `bankTransactionRef` with an audit record.
 *
 * - An ATM or counter withdrawal is held as unallocated cash: type `cash_withdrawal`, no
 *   category, so it counts against no category until the user allocates it; the allocation
 *   deadline comes from `budget.cash_allocation_deadline_hours`, counted from the end of quiet
 *   hours if it was read in them.
 * - A fee or interest charge is booked automatically to the bank fees category (created on the
 *   first fee when the user has none), type `bank_fee`.
 *
 * A fee of a cycle that left `running`, whose mail came late, is booked to that cycle with the
 * MW-438 rules. A late withdrawal is asked about instead (`onLateCardOrCash`).
 */
export function createBankEventHandler(deps: BankEventDeps) {
  const announce = async (userId: string, txn: TransactionRecord) => {
    await deps.publish({
      id: `txn-recorded-${txn.id}`,
      type: "txn.recorded",
      occurredAt: txn.occurredAt,
      userId,
      schemaVersion: 1,
      payload: {
        transactionId: txn.id,
        cycleId: txn.cycleId,
        amountVnd: txn.amountVnd,
        direction: txn.direction,
        transactionType: txn.transactionType,
        reconciliationResult: txn.reconciliationResult,
        categoryId: txn.categoryId,
        bankAccountId: txn.bankAccountId,
        memo: txn.memo,
      },
    } as EventEnvelope);
    await askForCategory(deps, userId, txn);
    await deps.store.markTransactionAnnounced(userId, txn.id);
  };

  const feesCategory = (
    record: SampleBudgetRecord,
    categories: SampleBudgetRecord["categories"],
    paying: { id: string },
    newId: string,
  ) => bankFeesCategory(record, categories, paying, newId, deps.locale);

  async function onBankEvent(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    const userId = event.userId;
    const record = await deps.store.find(userId);
    if (!record) return;
    const running = record.cycle.state === "running";

    const existing = record.transactions.find(
      (x) => x.bankTransactionRef === payload.bankTransactionRef,
    );
    if (existing) {
      const mine =
        existing.transactionType === "cash_withdrawal" || existing.transactionType === "bank_fee";
      // What a late booking still owes is sent by the coded-transfer handler, which runs first.
      if (running && mine && !existing.announced) {
        await announceLateOverspends(deps, userId, existing.cycleId, deps.now());
        await announce(userId, existing);
      }
      return;
    }

    if (payload.direction !== "out" || payload.amountVnd <= 0) return;
    const kind = classifyBankEvent(payload);
    const hint = payload.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
    if (!kind || !account) return;

    const settings =
      kind === "cash_withdrawal" || hasEndedCycle(record)
        ? ((await deps.readSettings?.(userId)) ?? {})
        : {};
    const late = hasEndedCycle(record) ? lateSpendOptions(settings) : undefined;
    const ended = late && endedCycleFor(record, payload.occurredAt, late.timeZone);
    if (ended ? kind !== "bank_fee" : !running || isGapSpend(record.cycle, payload)) return;

    const cycleId = (ended || record).cycle.id;
    const fees =
      kind === "bank_fee"
        ? feesCategory(
            record,
            (ended || record).categories,
            account,
            // Category ids are unique per cycle.
            ended ? `bank-fees-${userId}-${cycleId}` : `bank-fees-${userId}`,
          )
        : undefined;
    // Only a withdrawal waits for an answer, so only it has a deadline.
    const cashHours = cashDeadlineHoursFromSettings(settings);
    const txn: TransactionRecord = {
      id: deps.newId(),
      cycleId,
      receiptId: payload.receiptId,
      bankTransactionRef: payload.bankTransactionRef,
      bankAccountId: account.id,
      direction: "out",
      amountVnd: payload.amountVnd,
      occurredAt: payload.occurredAt,
      memo: payload.memo,
      counterparty: payload.counterparty,
      transactionType: kind,
      // A fee is fixed by the bank and a withdrawal awaits allocation: neither was planned.
      reconciliationResult: kind === "bank_fee" ? "unplanned" : "unknown",
      categoryId: fees?.id ?? null,
      ...(kind === "cash_withdrawal"
        ? {
            allocationDeadlineAt: questionDeadlineFromSettings(
              settings,
              deps.now(),
              new Date(cashAllocationDeadline(payload.occurredAt, cashHours)),
              cashHours,
            ),
          }
        : {}),
      announced: false,
    };

    if (ended && late) {
      const result = await deps.store.recordLateSpend(userId, txn, late, deps.now(), fees?.create);
      if (result !== "recorded") return;
      await announceLateOverspends(deps, userId, cycleId, deps.now());
      await announce(userId, txn);
      return;
    }
    const result = await deps.store.recordTransaction(
      userId,
      cycleId,
      txn,
      deps.now(),
      late ?? lateSpendOptions((await deps.readSettings?.(userId)) ?? {}),
      undefined,
      fees?.create,
    );
    if (result === "recorded") {
      await announceLateOverspends(deps, userId, cycleId, deps.now());
      await announce(userId, txn);
    }
    // The cycle left `running` during this delivery: a fee of it is now a late one.
    if (result === "not_running" && kind === "bank_fee") {
      const current = await deps.store.find(userId);
      if (current && current.cycle.state !== "running") await onBankEvent(event);
    }
  }

  return onBankEvent;
}
