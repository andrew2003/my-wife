/**
 * Receipts waiting for the user to confirm a first read of a bank layout (B-86). Ingest owns the
 * state; budget only shows what it read. Nothing here books or moves money: "Correct" and
 * "Wrong" are answered to ingest, and a rejected receipt is never booked.
 */
import type {
  AnomalyView,
  ConfirmationReason,
  ReceiptAwaitingConfirmation,
} from "@my-wife/contracts";
import { unbookedHeldReceipts } from "./held-receipts";
import type { SampleBudgetRecord } from "./onboarding";
import type { ReceiptStateRead } from "./receipt-reader";
import { matchTransferCode } from "./transfer-codes";

export type ReceiptStateReader = (
  userId: string,
  receiptId: string,
) => Promise<ReceiptStateRead | undefined>;

/** The id of the row for a receipt waiting for confirmation. */
export const confirmationAnomalyId = (receiptId: string) => `confirm-${receiptId}`;

/**
 * Pure: the short code of the category whose planned transfer code the memo holds, else null.
 * The memo is matched as data against issued codes, never interpreted.
 */
export function shortCodeInMemo(
  record: Pick<SampleBudgetRecord, "plannedItems" | "categories">,
  memo: string,
): string | null {
  const code = matchTransferCode(
    memo,
    record.plannedItems.map((i) => i.transferCode),
  );
  const item = record.plannedItems.find((i) => i.transferCode === code);
  return record.categories.find((c) => c.id === item?.categoryId)?.shortCode ?? null;
}

/** Pure: the only reason a read waits for the user is a layout no template reads yet. */
const reasonOf = (): ConfirmationReason => "new_layout";

/**
 * The anomaly list where each open unknown receipt, and each held receipt, that ingest still
 * holds in `needs_confirmation` becomes one `needs_confirmation` row with the read facts. An
 * unreadable receipt keeps its row as it was, so an ingest outage never hides an anomaly; `onUnreadable` is told about it.
 */
export async function withConfirmationRows(
  record: SampleBudgetRecord,
  anomalies: AnomalyView[],
  readState: ReceiptStateReader,
  isRejected?: (userId: string, receiptId: string) => Promise<boolean>,
  onUnreadable?: () => void,
): Promise<AnomalyView[]> {
  const candidates = new Set<string>();
  for (const a of record.anomalies) if (a.state === "open") candidates.add(a.receiptId);
  for (const h of unbookedHeldReceipts(record)) if (!h.confirmed) candidates.add(h.receiptId);
  const hints = new Map(
    (record.heldReceipts ?? []).flatMap((h) =>
      h.shortCodeHint ? [[h.receiptId, h.shortCodeHint]] : [],
    ),
  );
  const waiting = new Map<string, ReceiptAwaitingConfirmation>();
  // Held receipts the user rejected: they are never booked, so their row is gone for good.
  const rejected = new Set<string>();
  await Promise.all(
    [...candidates].map(async (receiptId) => {
      try {
        const read = await readState(record.userId, receiptId);
        if (!read && isRejected && (await isRejected(record.userId, receiptId))) {
          rejected.add(receiptId);
          return;
        }
        if (read?.state !== "needs_confirmation") return;
        waiting.set(receiptId, {
          receiptId,
          reason: reasonOf(),
          direction: read.facts.direction,
          amountVnd: read.facts.amountVnd,
          occurredAt: read.facts.occurredAt,
          memo: read.facts.memo,
          shortCode: shortCodeInMemo(record, read.facts.memo) ?? hints.get(receiptId) ?? null,
        });
      } catch {
        // Left as it was.
        onUnreadable?.();
      }
    }),
  );
  if (rejected.size > 0) {
    const open = new Set(
      record.anomalies.filter((a) => a.state === "open").map((a) => a.receiptId),
    );
    anomalies = anomalies.filter((a) => {
      const id = a.subjectRef.replace(/^receipt:/, "");
      return !(a.id === `held-${id}` && rejected.has(id) && !open.has(id));
    });
  }
  if (waiting.size === 0) return anomalies;
  const out: AnomalyView[] = [];
  const done = new Set<string>();
  for (const a of anomalies) {
    const id = a.subjectRef.replace(/^receipt:/, "");
    const receipt = waiting.get(id);
    if (!receipt) {
      out.push(a);
    } else if (!done.has(id)) {
      done.add(id);
      out.push({
        id: confirmationAnomalyId(id),
        kind: "needs_confirmation",
        subjectRef: a.subjectRef,
        receipt,
      });
    }
  }
  return out;
}
