import type { EventEnvelope } from "@my-wife/contracts";
import { answerWaitingTest, type TestReceipt } from "./bank-mail";
import type { PipelineDeps } from "./pipeline";

/** Announces a verified receipt that answers a waiting check; true means: do not book it. */
export async function answerTestCheck(
  deps: PipelineDeps,
  emit: (type: EventEnvelope["type"], payload: unknown) => Promise<void>,
  receipt: TestReceipt & { receiptId: string },
): Promise<boolean> {
  if (!deps.bankMail) return false;
  return answerWaitingTest(
    deps.bankMail,
    receipt,
    async () =>
      (await deps.testReadTimeout?.(receipt.userId)) ?? deps.settings.testReadTimeoutMinutes,
    (setting) =>
      emit("receipt.test_read", {
        receiptId: receipt.receiptId,
        bankAccountId: setting.bankAccountId,
        bankAccountHint: setting.bankAccountHint,
        sender: setting.senderKey,
      }),
  );
}
