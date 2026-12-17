import type { EventEnvelope } from "@my-wife/contracts";
import type { IngestStore, ReceiptRecord } from "./store";

/**
 * Events that announce a saved receipt are written with it (`pendingEvent`) and cleared once
 * published, so a failed publish or a stopped process does not lose them. A repeated publish
 * carries the same event id and receipt, and consumers book once per bank reference.
 */
export type OutboxDeps = {
  store: IngestStore;
  publish: (event: EventEnvelope) => Promise<void>;
};

/** Publishes the event a receipt still owes, if any. */
export async function publishOwed(deps: OutboxDeps, record: ReceiptRecord): Promise<void> {
  const event = record.pendingEvent;
  if (!event) return;
  await deps.publish(event);
  await deps.store.clearPendingEvent(record.userId, record.id, event.id);
}

/** Saves the receipt together with its event, then publishes it. */
export async function saveAndPublish(
  deps: OutboxDeps,
  record: ReceiptRecord,
  event: EventEnvelope,
): Promise<void> {
  const owing = { ...record, pendingEvent: event };
  await deps.store.save(owing);
  await publishOwed(deps, owing);
}

/** Publishes every owed event; one that fails stays owed and does not hold up the others. */
export async function republishOwed(
  deps: OutboxDeps,
  onError: (err: unknown) => void = () => undefined,
): Promise<{ published: number; failed: number }> {
  const result = { published: 0, failed: 0 };
  for (const { userId, receiptId, event } of await deps.store.listPendingEvents()) {
    try {
      await deps.publish(event);
      await deps.store.clearPendingEvent(userId, receiptId, event.id);
      result.published += 1;
    } catch (err) {
      result.failed += 1;
      onError(err);
    }
  }
  return result;
}

/**
 * Retries the owed events at every tick. The first run waits one tick too, so that after a
 * restart of the whole stack the consumers are subscribed again. Returns the stop function.
 */
export function startOwedRetry(
  deps: OutboxDeps,
  tickMs: number,
  onError: (err: unknown) => void,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void republishOwed(deps, onError)
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, tickMs);
  return () => clearInterval(timer);
}
