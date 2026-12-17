/**
 * Reads the facts of an unknown receipt from ingest (`GET /receipts/:receiptId`), because
 * `receipt.unknown` carries only the receipt id. It throws whenever the facts cannot be read, so
 * the delivery is not acknowledged and is tried again. Email-derived data: nothing from the
 * answer is ever put into an error or a log.
 */
import { ReceiptParsedPayloadSchema } from "@my-wife/contracts";
import type { UnknownSpendDeps } from "./unknown-spend";

/** A technical limit on one internal call, not a user setting. */
const TIMEOUT_MS = 10_000;

const unreadable = (why: string) => new Error(`receipt facts not readable: ${why}`);

export function createReceiptReader(opts: {
  ingestUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): UnknownSpendDeps["readReceipt"] {
  return async (userId, receiptId) => {
    const doFetch = opts.fetchFn ?? fetch;
    let status: number;
    let body: unknown;
    try {
      const res = await doFetch(`${opts.ingestUrl}/receipts/${encodeURIComponent(receiptId)}`, {
        headers: { "x-user-id": userId },
        signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
      });
      status = res.status;
      body = res.ok ? await res.json() : undefined;
    } catch {
      throw unreadable("ingest did not answer");
    }
    const answer = body as { ok?: boolean; data?: { receipt?: unknown } } | undefined;
    const parsed = ReceiptParsedPayloadSchema.safeParse(
      answer?.ok ? answer.data?.receipt : undefined,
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
