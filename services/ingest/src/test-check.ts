import type { EventEnvelope } from "@my-wife/contracts";
import { answerWaitingTest, mayAnswerTest, type TestReceipt } from "./bank-mail";
import type { PipelineDeps } from "./pipeline";
import type { ReceiptRecord } from "./store";

const timeoutOf = (deps: PipelineDeps, userId: string) => async () =>
  (await deps.testReadTimeout?.(userId)) ?? deps.settings.testReadTimeoutMinutes;

/**
 * True when a mail that is still to be read may be a test transaction. Its unknown spend is
 * then not announced until the read shows it is not.
 */
export async function mayBeTestReceipt(
  deps: PipelineDeps,
  mail: { userId: string; senderKey: string; receivedAt: Date },
): Promise<boolean> {
  if (!deps.bankMail) return false;
  return mayAnswerTest(deps.bankMail, mail, timeoutOf(deps, mail.userId));
}

/**
 * Announces a verified receipt that answers a waiting check; true means: do not book it. The
 * receipt is saved as the test, with the event it owes, before the event is published, so a
 * later delivery is recognised even if the process stops in between. A failed publish puts
 * `undo` back, and the check with it, so a redelivery can answer it.
 */
export async function answerTestCheck(
  deps: PipelineDeps,
  envelope: (type: EventEnvelope["type"], payload: unknown) => EventEnvelope,
  receipt: TestReceipt,
  keep: { record: ReceiptRecord; undo: ReceiptRecord },
): Promise<boolean> {
  if (!deps.bankMail) return false;
  const { record, undo } = keep;
  return answerWaitingTest(
    deps.bankMail,
    receipt,
    timeoutOf(deps, receipt.userId),
    async (setting) => {
      const event = envelope("receipt.test_read", {
        receiptId: record.id,
        bankAccountId: setting.bankAccountId,
        bankAccountHint: setting.bankAccountHint,
        sender: setting.senderKey,
      });
      await deps.store.save({ ...record, testRead: true, pendingEvent: event });
      try {
        await deps.publish(event);
      } catch (err) {
        await deps.store.save(undo);
        throw err;
      }
      // Outside the `try`: once published the receipt stays the test, whatever fails here.
      await deps.store.clearPendingEvent(record.userId, record.id, event.id);
    },
  );
}
