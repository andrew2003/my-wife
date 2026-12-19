/**
 * Receipts delivered while the cycle cannot book them (MW-405). Nothing here moves money: a held
 * receipt is only kept and listed for the user, and it leaves the list once the ledger holds it.
 */
import type { EventEnvelope } from "@my-wife/contracts";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { isGapSpend } from "./transactions";
import type { UnknownReceipt } from "./unknown-spend";

export interface HeldReceipt {
  receiptId: string;
  /** The cycle and its state when the receipt was delivered. */
  cycleId: string;
  cycleState: SampleBudgetRecord["cycle"]["state"];
  heldAt: string;
  /** Absent for an unknown receipt, whose facts stay in ingest. Email-derived, untrusted. */
  facts?: UnknownReceipt;
  /**
   * Set when the facts came in `receipt.parsed`, so they were parsed or confirmed by the user.
   * Facts of an unknown receipt may be an undecided or rejected model read.
   */
  confirmed?: true;
  /** Set when ingest used up its retries without readable facts (`receipt.failed`, #1001). */
  failed?: true;
  /**
   * Short code of the category the receipt belongs to when its memo holds no transfer code. Only
   * the demo seed sets it (B-93); a transfer code in the memo wins over it.
   */
  shortCodeHint?: string;
}

/**
 * For the durable consumers only (main.ts). Without a budget record there is nowhere to keep a
 * receipt, so the delivery fails: it is redelivered and finally dead-lettered (MW-400) instead of
 * being acknowledged and lost.
 */
export function requireBudget(
  store: Pick<SampleBudgetStore, "find">,
  handler: (event: EventEnvelope) => Promise<void>,
): (event: EventEnvelope) => Promise<void> {
  return async (event) => {
    if (!(await store.find(event.userId))) throw new Error("no budget to keep the receipt in");
    await handler(event);
  };
}

export function heldReceiptOf(
  record: SampleBudgetRecord,
  receiptId: string,
  at: Date,
  facts?: UnknownReceipt,
  shortCodeHint?: string,
): HeldReceipt {
  return {
    receiptId,
    cycleId: record.cycle.id,
    cycleState: record.cycle.state,
    heldAt: at.toISOString(),
    ...(facts ? { facts } : {}),
    ...(shortCodeHint ? { shortCodeHint } : {}),
  };
}

/** Pure: whether two held entries, or an entry and a ledger row, are the same receipt. */
export function sameReceipt(
  held: Pick<HeldReceipt, "receiptId" | "facts">,
  other: { receiptId?: string; bankTransactionRef?: string },
): boolean {
  const ref = held.facts?.bankTransactionRef;
  return (
    held.receiptId === other.receiptId || (ref !== undefined && ref === other.bankTransactionRef)
  );
}

/**
 * Pure: the held receipts that the ledger does not show anywhere else (not booked, not a funding
 * or its sending leg, not an unknown expense). A leg only waiting for its pair still shows.
 */
export function unbookedHeldReceipts(
  record: Pick<SampleBudgetRecord, "heldReceipts" | "transactions" | "fundings" | "anomalies"> &
    Partial<Pick<SampleBudgetRecord, "accounts">>,
): HeldReceipt[] {
  const rows = [
    ...record.transactions,
    ...record.fundings,
    ...record.fundings.map((f) => ({ bankTransactionRef: f.sourceLegRef })),
    ...record.anomalies.map((a) => ({
      receiptId: a.receiptId,
      bankTransactionRef: a.receipt.bankTransactionRef,
    })),
  ];
  return (record.heldReceipts ?? []).filter(
    (h) => !rows.some((row) => sameReceipt(h, row)) && !duplicatesBookedSpend(record, h),
  );
}

/**
 * Pure: whether a receipt the user confirmed repeats a purchase the ledger already holds: the
 * same account, direction, amount and instant under another bank reference (MW-501). It is the
 * same money, so it explains no extra gap and needs no further answer. An unconfirmed read is
 * never dropped here, because the user has still to answer it.
 */
function duplicatesBookedSpend(
  record: Pick<SampleBudgetRecord, "transactions"> & Partial<Pick<SampleBudgetRecord, "accounts">>,
  held: HeldReceipt,
): boolean {
  const { facts } = held;
  if (!held.confirmed || !facts) return false;
  const hint = facts.bankAccountHint.trim().toUpperCase();
  const account = record.accounts?.find((a) => a.code.toUpperCase() === hint);
  if (!account) return false;
  return record.transactions.some(
    (t) =>
      t.bankAccountId === account.id &&
      t.direction === facts.direction &&
      t.amountVnd === facts.amountVnd &&
      Date.parse(t.occurredAt) === Date.parse(facts.occurredAt),
  );
}

/**
 * Runs after the `receipt.parsed` handlers: when the cycle is not running, or the spend is from
 * before it opened (MW-413), what they did not book is kept. The record is read again, so a cycle that closed during the delivery counts.
 */
export function createParsedReceiptKeeper(deps: { store: SampleBudgetStore; now: () => Date }) {
  return async function keepParsedReceipt(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    const record = await deps.store.find(event.userId);
    if (!record) return;
    // An entry kept from an unconfirmed read takes the confirmed facts whatever the cycle does.
    const awaited = record.heldReceipts?.some(
      (h) => !h.confirmed && sameReceipt(h, { receiptId: payload.receiptId }),
    );
    if (record.cycle.state === "running" && !isGapSpend(record.cycle, payload) && !awaited) return;
    const at = deps.now();
    const facts: UnknownReceipt = {
      bankTransactionRef: payload.bankTransactionRef,
      bankAccountHint: payload.bankAccountHint,
      direction: payload.direction,
      amountVnd: payload.amountVnd,
      occurredAt: payload.occurredAt,
      memo: payload.memo,
      counterparty: payload.counterparty,
    };
    const held: HeldReceipt = {
      ...heldReceiptOf(record, payload.receiptId, at, facts),
      confirmed: true,
    };
    // Listed as an unconfirmed entry: a repeat of a booked purchase is still kept as confirmed.
    const { confirmed: _confirmed, ...unconfirmed } = held;
    const listed = unbookedHeldReceipts({ ...record, heldReceipts: [unconfirmed] });
    if (listed.length > 0) await deps.store.holdReceipt(event.userId, held, at);
  };
}

/**
 * Handles `receipt.failed`: ingest could not read or verify the receipt and its retries are used
 * up. The receipt is kept with no facts, so the user sees an anomaly for it even without an
 * amount. Nothing is booked, whatever the cycle state. Redelivery keeps one entry.
 */
export function createReceiptFailedHandler(deps: {
  store: Pick<SampleBudgetStore, "find" | "holdReceipt">;
  now: () => Date;
}): (event: EventEnvelope) => Promise<void> {
  return async (event) => {
    if (event.type !== "receipt.failed") return;
    const { payload } = event as EventEnvelope<"receipt.failed">;
    const record = await deps.store.find(event.userId);
    if (!record || record.testReceiptIds?.includes(payload.receiptId)) return;
    const at = deps.now();
    await deps.store.holdReceipt(
      event.userId,
      { ...heldReceiptOf(record, payload.receiptId, at), failed: true },
      at,
    );
  };
}
