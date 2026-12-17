import type { EventEnvelope } from "@my-wife/contracts";
import { answerWaitingTest, mayAnswerTest, type TestReceipt } from "./bank-mail";
import type { PipelineDeps } from "./pipeline";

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

/** Announces a verified receipt that answers a waiting check; true means: do not book it. */
export async function answerTestCheck(
  deps: PipelineDeps,
  emit: (type: EventEnvelope["type"], payload: unknown) => Promise<void>,
  receipt: TestReceipt & { receiptId: string },
): Promise<boolean> {
  if (!deps.bankMail) return false;
  return answerWaitingTest(deps.bankMail, receipt, timeoutOf(deps, receipt.userId), (setting) =>
    emit("receipt.test_read", {
      receiptId: receipt.receiptId,
      bankAccountId: setting.bankAccountId,
      bankAccountHint: setting.bankAccountHint,
      sender: setting.senderKey,
    }),
  );
}
