/**
 * Reads the facts of an unknown receipt from ingest (`GET /receipts/:receiptId`), because
 * `receipt.unknown` carries only the receipt id. It throws whenever the facts cannot be read, so
 * the delivery is not acknowledged and is tried again. Email-derived data: nothing from the
 * answer is ever put into an error or a log. A receipt the user rejected has no facts to read, and
 * `createRejectionCheck` tells that apart before money is booked (MW-420).
 */
import { ReceiptParsedPayloadSchema, ReceiptViewResponseSchema } from "@my-wife/contracts";
import type { ReceiptState } from "@my-wife/contracts";
import type { UnknownReceipt, UnknownSpendDeps } from "./unknown-spend";

/** A technical limit on one internal call, not a user setting. */
const TIMEOUT_MS = 10_000;

/** Ingest's error code of a read the user rejected. */
const REJECTED_CODE = "ingest.receipt_rejected";

const unreadable = (why: string) => new Error(`receipt facts not readable: ${why}`);

export interface ReceiptReaderOptions {
  ingestUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/** One internal call to ingest; throws when it gives no readable answer. */
async function fetchReceipt(opts: ReceiptReaderOptions, userId: string, receiptId: string) {
  const doFetch = opts.fetchFn ?? fetch;
  try {
    const res = await doFetch(`${opts.ingestUrl}/receipts/${encodeURIComponent(receiptId)}`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
    });
    const answer = (await res.json().catch(() => undefined)) as
      { ok?: boolean; data?: { receipt?: unknown }; error?: { code?: unknown } } | undefined;
    return { ok: res.ok, status: res.status, answer };
  } catch {
    throw unreadable("ingest did not answer");
  }
}

/** Resolves to undefined only for a receipt the user rejected: there is nothing to ask about. */
export function createReceiptReader(opts: ReceiptReaderOptions): UnknownSpendDeps["readReceipt"] {
  return async (userId, receiptId) => {
    const { ok, status, answer } = await fetchReceipt(opts, userId, receiptId);
    if (status === 404 && answer?.error?.code === REJECTED_CODE) return undefined;
    const parsed = ReceiptParsedPayloadSchema.safeParse(
      ok && answer?.ok ? answer.data?.receipt : undefined,
    );
    if (!parsed.success || parsed.data.receiptId !== receiptId) throw unreadable(`HTTP ${status}`);
    const r = parsed.data;
    return {
      bankTransactionRef: r.bankTransactionRef,
      bankAccountHint: r.bankAccountHint,
      direction: r.direction,
      amountVnd: r.amountVnd,
      occurredAt: r.occurredAt,
      memo: r.memo,
      counterparty: r.counterparty,
    };
  };
}

/**
 * Whether the user rejected this receipt. "No" is only ingest's own answer (the receipt, or that
 * it has none); anything else throws, so money is not booked on a guess.
 */
export function createRejectionCheck(
  opts: ReceiptReaderOptions,
): NonNullable<UnknownSpendDeps["isReceiptRejected"]> {
  return async (userId, receiptId) => {
    const { ok, status, answer } = await fetchReceipt(opts, userId, receiptId);
    const code = status === 404 ? answer?.error?.code : undefined;
    if (code === REJECTED_CODE) return true;
    if (code === "not_found" || (ok && answer?.ok)) return false;
    throw unreadable(`HTTP ${status}`);
  };
}

/** A receipt as ingest holds it: its state, its read facts, and the template that read it. */
export interface ReceiptStateRead {
  state: ReceiptState;
  facts: UnknownReceipt;
  templateId?: string;
}

/**
 * Reads the state and facts of one receipt (`GET /receipts/:receiptId`) for the overview. Resolves
 * to undefined when ingest has no facts for it (missing or rejected) and throws when it cannot be
 * read at all; the caller then leaves the receipt as it was.
 */
export function createReceiptStateReader(opts: ReceiptReaderOptions) {
  return async (userId: string, receiptId: string): Promise<ReceiptStateRead | undefined> => {
    const { ok, status, answer } = await fetchReceipt(opts, userId, receiptId);
    if (status === 404) return undefined;
    const parsed = ReceiptViewResponseSchema.safeParse(ok ? answer : undefined);
    if (!parsed.success || !parsed.data.ok || parsed.data.data.receipt.receiptId !== receiptId) {
      throw unreadable(`HTTP ${status}`);
    }
    const { state, receipt: r } = parsed.data.data;
    return {
      state,
      facts: {
        bankTransactionRef: r.bankTransactionRef,
        bankAccountHint: r.bankAccountHint,
        direction: r.direction,
        amountVnd: r.amountVnd,
        occurredAt: r.occurredAt,
        memo: r.memo,
        counterparty: r.counterparty,
      },
      ...(r.templateId ? { templateId: r.templateId } : {}),
    };
  };
}
