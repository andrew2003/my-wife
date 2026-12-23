import { announceLateOverspends, lateSpendOptions } from "./late-spend";
import { SETTINGS, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { isNextCycleMoney } from "./early-funding";
import { findFundingOfLeg } from "./funding";
import {
  findRefundOriginal,
  isInternalTransferPair,
  parseInternalTransferMemo,
  splitRefund,
  type PairLeg,
} from "./refunds";
import { refundCandidates } from "./reversals";
import type {
  IncomePoolEntry,
  PendingLeg,
  SampleBudgetRecord,
  SampleBudgetStore,
} from "./onboarding";
import type { TransactionRecord } from "./transactions";

export interface RefundTransferDeps {
  store: SampleBudgetStore;
  now: () => Date;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /** Whether the user rejected an unknown read; throws when it cannot be told. */
  isReceiptRejected?: (userId: string, receiptId: string) => Promise<boolean>;
}

/** Match window from the user's settings; an invalid or missing value falls back to the default. */
export function matchWindowFromSettings(settings: Partial<Record<SettingKey, unknown>>): number {
  const value = settings["budget.internal_transfer_match_window_minutes"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : SETTINGS["budget.internal_transfer_match_window_minutes"].default;
}

/**
 * Handles `receipt.parsed` for refunds and internal transfers (spec 10 section 5), after the
 * coded and planned rules had their turn. Everything is booked once per `bankTransactionRef`
 * with an audit record; `txn.recorded` and `income.recorded` use deterministic ids and a failed
 * publish is retried by the next delivery of the same receipt.
 *
 * - Own accounts: a `MW-DC-<from>-<to>` memo, or an out leg and an in leg of two declared
 *   accounts with an equal amount inside the match window, become `internal_transfer`
 *   transactions with no category. A leg waiting for its pair is held.
 * - Incoming money from a counterparty previously paid is a `refund` linked to the original.
 *   Up to the original amount returns to the category; the excess goes to the income pool. An
 *   original of an earlier cycle restores nothing and the whole refund is income.
 * - The original may be a purchase still waiting for its booking: the refund names its bank
 *   reference and is linked when it is booked. This, and the return of a booked unknown purchase,
 *   is also taken while the cycle is no longer `running`.
 */
export function createRefundTransferHandler(deps: RefundTransferDeps) {
  const announceTxn = async (userId: string, txn: TransactionRecord) => {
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
    await deps.store.markTransactionAnnounced(userId, txn.id);
  };

  const announceIncome = async (userId: string, entry: IncomePoolEntry) => {
    await deps.publish({
      id: `income-recorded-${entry.id}`,
      type: "income.recorded",
      occurredAt: entry.receivedAt,
      userId,
      schemaVersion: 1,
      payload: { entryId: entry.id, amountVnd: entry.amountVnd, payer: entry.payer },
    } as EventEnvelope);
    await deps.store.markIncomeAnnounced(userId, entry.id);
  };

  /**
   * Publishes what an earlier delivery booked but could not announce. The other leg of an
   * internal transfer was held and acknowledged before, so no delivery of its own comes back:
   * every unannounced transfer leg is sent. The record is read again, after the coded handler.
   */
  async function announcePending(userId: string, booked: TransactionRecord) {
    const record = await deps.store.find(userId);
    if (!record) return;
    const owed = record.transactions.filter(
      (t) =>
        !t.announced &&
        (t.id === booked.id ||
          (booked.transactionType === "internal_transfer" &&
            t.transactionType === "internal_transfer")),
    );
    for (const txn of owed) await announceTxn(userId, txn);
    for (const entry of record.incomePool) {
      if (entry.sourceTransactionId === booked.id && !entry.announced) {
        await announceIncome(userId, entry);
      }
    }
  }

  const legTxn = (
    leg: PendingLeg,
    cycleId: string,
    counterparty: string | null,
    id: string,
  ): TransactionRecord => ({
    id,
    cycleId,
    receiptId: leg.receiptId,
    bankTransactionRef: leg.bankTransactionRef,
    bankAccountId: leg.bankAccountId,
    direction: leg.direction,
    amountVnd: leg.amountVnd,
    occurredAt: leg.occurredAt,
    memo: leg.memo,
    counterparty,
    transactionType: "internal_transfer",
    reconciliationResult: "internal_transfer",
    categoryId: null,
    announced: false,
  });

  /**
   * Whether an outgoing receipt is the sending leg of a funding transfer. The funding row
   * already shows that money, so the leg is not held for another pair. This also applies while
   * the cycle still awaits funds.
   */
  async function isFundingSource(
    userId: string,
    record: SampleBudgetRecord,
    payload: EventEnvelope<"receipt.parsed">["payload"],
  ): Promise<boolean> {
    const ref = payload.bankTransactionRef;
    if (payload.direction !== "out" || parseInternalTransferMemo(payload.memo)) return false;
    if (record.transactions.some((t) => t.bankTransactionRef === ref)) return false;
    if (record.fundings.some((f) => f.sourceLegRef === ref)) return true;
    const hint = payload.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
    if (!account) return false;
    const funding = findFundingOfLeg(
      {
        accountId: account.id,
        direction: "out",
        amountVnd: payload.amountVnd,
        occurredAt: payload.occurredAt,
      },
      record.fundings,
      record.accounts.map((a) => a.id),
      matchWindowFromSettings((await deps.readSettings?.(userId)) ?? {}),
    );
    if (!funding) return false;
    await deps.store.settleFundingSource(
      userId,
      funding.bankTransactionRef,
      { bankTransactionRef: ref, bankAccountId: account.id, occurredAt: payload.occurredAt },
      deps.now(),
    );
    return true;
  }

  const toLeg = (
    payload: EventEnvelope<"receipt.parsed">["payload"],
    bankAccountId: string,
  ): PendingLeg => ({
    receiptId: payload.receiptId,
    bankTransactionRef: payload.bankTransactionRef,
    bankAccountId,
    direction: payload.direction,
    amountVnd: payload.amountVnd,
    occurredAt: payload.occurredAt,
    memo: payload.memo,
    counterparty: payload.counterparty,
  });

  /**
   * While the cycle awaits funds nothing can be booked here, but the sending leg of a funding
   * can arrive before the funding itself, so an unbooked outgoing leg of a declared account is
   * held for it. A leg no funding claims stays held, like any leg without a pair.
   */
  async function holdSendingLeg(
    userId: string,
    record: SampleBudgetRecord,
    payload: EventEnvelope<"receipt.parsed">["payload"],
  ): Promise<void> {
    if (payload.direction !== "out" || payload.amountVnd <= 0) return;
    if (parseInternalTransferMemo(payload.memo)) return;
    const ref = payload.bankTransactionRef;
    if (record.transactions.some((t) => t.bankTransactionRef === ref)) return;
    const hint = payload.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
    if (account) await deps.store.holdLeg(userId, toLeg(payload, account.id));
  }

  /** The original of an incoming receipt; a purchase whose read was rejected is none. */
  async function findOriginal(
    userId: string,
    record: SampleBudgetRecord,
    payload: EventEnvelope<"receipt.parsed">["payload"],
  ) {
    let candidates = refundCandidates(record).filter(
      (c) => c.unbooked?.receipt.bankTransactionRef !== payload.bankTransactionRef,
    );
    for (;;) {
      const found = findRefundOriginal(payload, candidates);
      const pending = found?.original.unbooked;
      const rejected =
        pending && !pending.bookAs && (await deps.isReceiptRejected?.(userId, pending.receiptId));
      if (!rejected) return found;
      candidates = candidates.filter((c) => c !== found!.original);
    }
  }

  /** Books the incoming receipt as a refund when it has an original; false when it has none. */
  async function bookAsRefund(
    event: EventEnvelope,
    record: SampleBudgetRecord,
    leg: PendingLeg,
  ): Promise<boolean> {
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    const userId = event.userId;
    if (isNextCycleMoney(record, payload)) return false;
    const found = await findOriginal(userId, record, payload);
    if (!found) return false;
    const { original, alreadyRestoredVnd } = found;
    const cycleId = record.cycle.id;
    const sameCycle = original.cycleId === cycleId;
    const running = record.cycle.state === "running";
    // A `closing` cycle is not closed yet, so a return of any of its charges is netted against it
    // (spec 10 section 3). Once closed, only an unknown purchase of this cycle can be restored.
    const closing = record.cycle.state === "closing";
    if (!running && (!sameCycle || (!closing && original.transactionType !== "unknown"))) {
      return false;
    }

    const split = splitRefund({
      originalVnd: original.amountVnd,
      alreadyRestoredVnd,
      refundVnd: payload.amountVnd,
      sameCycle,
    });
    const pendingRef = original.unbooked?.receipt.bankTransactionRef;
    const txn: TransactionRecord = {
      ...legTxn(leg, cycleId, payload.counterparty, deps.newId()),
      transactionType: "refund",
      reconciliationResult: "adjusted",
      categoryId: original.categoryId,
      ...(pendingRef ? { reversalOfRef: pendingRef } : { refundOfTransactionId: original.id }),
      restoredVnd: split.restoredVnd,
    };
    const income: IncomePoolEntry | undefined =
      split.incomeVnd > 0
        ? {
            id: `income-${txn.id}`,
            amountVnd: split.incomeVnd,
            payer: payload.counterparty ?? "",
            receivedAt: payload.occurredAt,
            sourceTransactionId: txn.id,
            allocatedCycleId: null,
            announced: false,
          }
        : undefined;
    const result =
      pendingRef || !running
        ? await deps.store.recordReversal(userId, txn, deps.now(), income)
        : await deps.store.recordTransaction(
            userId,
            cycleId,
            txn,
            deps.now(),
            lateSpendOptions((await deps.readSettings?.(userId)) ?? {}),
            income,
          );
    // Booked while this delivery waited: match again, against the transaction it is now.
    if (result === "purchase_booked") await onRefundOrTransfer(event);
    if (result !== "recorded") return true;
    // A refund of a closed week changes its excess (#1564).
    await announceLateOverspends(deps, userId, cycleId, deps.now());
    await announceTxn(userId, txn);
    if (income) await announceIncome(userId, income);
    return true;
  }

  /**
   * Books a leg as an internal transfer when it is one: its memo names two declared own accounts,
   * or a held opposite leg of another own account pairs with it (same amount, inside the match
   * window). Returns false when it is neither, so the caller decides what the leg is.
   */
  async function bookOwnTransfer(
    userId: string,
    record: SampleBudgetRecord,
    payload: EventEnvelope<"receipt.parsed">["payload"],
    account: { id: string },
    leg: PendingLeg,
  ): Promise<boolean> {
    const cycleId = record.cycle.id;
    const bookTransfer = async (legs: { leg: PendingLeg; id: string }[]) => {
      const txns = legs.map((l) => legTxn(l.leg, cycleId, null, l.id));
      const result = await deps.store.recordInternalTransfer(userId, cycleId, txns, deps.now());
      if (result !== "recorded") return;
      for (const txn of txns) await announceTxn(userId, txn);
    };

    // A leg whose memo names two declared own accounts is an internal transfer on its own.
    const named = parseInternalTransferMemo(payload.memo);
    if (named) {
      const from = record.accounts.find((a) => a.code.toUpperCase() === named.from);
      const to = record.accounts.find((a) => a.code.toUpperCase() === named.to);
      if (from && to && from.id !== to.id) {
        const mine = payload.direction === "out" ? from.id : to.id;
        if (account.id === mine) {
          await bookTransfer([{ leg, id: deps.newId() }]);
          return true;
        }
      }
    }

    // A held opposite leg of another own account completes the pair.
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const windowMinutes = matchWindowFromSettings(settings);
    const ownIds = record.accounts.map((a) => a.id);
    const asPair = (l: PendingLeg): PairLeg => ({
      accountId: l.bankAccountId,
      direction: l.direction,
      amountVnd: l.amountVnd,
      occurredAt: l.occurredAt,
    });
    const partner = record.pendingLegs.find((held) =>
      leg.direction === "in"
        ? isInternalTransferPair(asPair(held), asPair(leg), ownIds, windowMinutes)
        : isInternalTransferPair(asPair(leg), asPair(held), ownIds, windowMinutes),
    );
    if (!partner) return false;
    await bookTransfer([
      { leg: partner, id: deps.newId() },
      { leg, id: deps.newId() },
    ]);
    return true;
  }

  async function onRefundOrTransfer(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    const userId = event.userId;
    const record = await deps.store.find(userId);
    if (!record || (await isFundingSource(userId, record, payload))) return;
    // Booked by an earlier delivery: only events can be owed, even after the cycle closed.
    const existing = record.transactions.find(
      (t) => t.bankTransactionRef === payload.bankTransactionRef,
    );
    if (existing) {
      if (
        existing.transactionType === "refund" ||
        existing.transactionType === "internal_transfer"
      ) {
        await announceLateOverspends(deps, userId, existing.cycleId, deps.now());
        await announcePending(userId, existing);
      }
      return;
    }
    // A late payment waiting for its category is not a leg of an own-account transfer.
    const ref = payload.bankTransactionRef;
    if (record.anomalies.some((a) => a.bookAs && a.receipt.bankTransactionRef === ref)) return;
    if (record.cycle.state === "awaiting_funds") {
      const hint = payload.bankAccountHint.trim().toUpperCase();
      const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
      if (!account || payload.amountVnd <= 0) return;
      const leg = toLeg(payload, account.id);
      // A transfer between own accounts is booked before the cycle opens as well, so neither
      // account shows a gap (MW-346). A sending leg that no pair claims may still be a funding's.
      if (await bookOwnTransfer(userId, record, payload, account, leg)) return;
      if (payload.direction === "in") {
        // Money returned for a purchase of this cycle that has a question and no booking yet.
        if (await bookAsRefund(event, record, leg)) return;
        await deps.store.holdLeg(userId, leg);
        return;
      }
      await holdSendingLeg(userId, record, payload);
      return;
    }
    const running = record.cycle.state === "running";
    if (!running && payload.direction !== "in") return;

    const hint = payload.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
    if (!account || payload.amountVnd <= 0) return;
    const leg = toLeg(payload, account.id);

    if (!running) {
      if (!parseInternalTransferMemo(payload.memo)) await bookAsRefund(event, record, leg);
      return;
    }
    if (await bookOwnTransfer(userId, record, payload, account, leg)) return;

    if (payload.direction === "in" && (await bookAsRefund(event, record, leg))) return;

    // Not classified here: keep the leg in case its pair arrives later.
    await deps.store.holdLeg(userId, leg);
  }

  return onRefundOrTransfer;
}
