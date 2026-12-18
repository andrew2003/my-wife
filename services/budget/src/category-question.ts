/**
 * Asks the user for the category of a cash withdrawal or foreign card payment when it is recorded,
 * so it can be set before the deadline books it to the `want` list (MW-454, spec 10 section 5).
 * The answer only labels a transaction that is already booked; no money moves.
 */
import type { EventEnvelope } from "@my-wife/contracts";
import type { SampleBudgetStore } from "./onboarding";
import type { ReclassifyResult } from "./over-limit";
import type { TransactionRecord } from "./transactions";
import { awaitsCategory } from "./deadline-allocation";
import { ASK_KIND, BUDGET_SOURCE, offeredCategories } from "./unknown-spend";

/** Ids of these questions start with this prefix; an anomaly question starts with `q-` and an id. */
const QUESTION_PREFIX = "q-txn-";

export const categoryQuestionId = (transactionId: string) => `${QUESTION_PREFIX}${transactionId}`;

export interface CategoryQuestionDeps {
  store: SampleBudgetStore;
  now: () => Date;
  publish: (event: EventEnvelope) => void | Promise<void>;
}

/**
 * Publishes `ask.budget_category` for `txn` when it still awaits a category. The event id is
 * deterministic, so a redelivery asks once. Must run before the transaction is marked announced:
 * a failed publish then leaves the question owed to the next delivery.
 */
export async function askForCategory(
  deps: CategoryQuestionDeps,
  userId: string,
  txn: TransactionRecord,
): Promise<void> {
  if (!awaitsCategory(txn) || !txn.allocationDeadlineAt) return;
  const record = await deps.store.find(userId);
  if (!record || txn.cycleId !== record.cycle.id) return;
  const options = offeredCategories(record.categories).map((c) => ({
    value: c.id,
    labelKey: c.name,
  }));
  if (options.length === 0) return;
  await deps.publish({
    id: `ask-budget-category-txn-${txn.id}`,
    type: "ask.budget_category",
    occurredAt: deps.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload: {
      questionId: categoryQuestionId(txn.id),
      kind: ASK_KIND,
      subjectRef: `transaction:${txn.id}`,
      options,
      expiresAt: txn.allocationDeadlineAt,
      params: {
        amountVnd: txn.amountVnd,
        occurredAt: txn.occurredAt,
        transactionId: txn.id,
      },
    },
  } as EventEnvelope);
}

/**
 * Handles the chat answer to such a question. Returns false when the event is not one, so the
 * unknown-expense handler can take it. An answer is applied only while the transaction still
 * awaits a category and only for an offered category; otherwise it is ignored.
 */
export function createCategoryQuestionReplyHandler(deps: {
  store: SampleBudgetStore;
  reclassify: (
    userId: string,
    transactionId: string,
    categoryId: string,
  ) => Promise<ReclassifyResult>;
}) {
  return async function onReply(event: EventEnvelope): Promise<boolean> {
    if (event.type !== "notify.reply_received") return false;
    const { payload } = event as EventEnvelope<"notify.reply_received">;
    if (!payload.questionId.startsWith(QUESTION_PREFIX)) return false;
    if (payload.sourceService !== BUDGET_SOURCE || payload.kind !== ASK_KIND) return true;
    const record = await deps.store.find(event.userId);
    const txn = record?.transactions.find((t) => categoryQuestionId(t.id) === payload.questionId);
    if (!record || !txn || !awaitsCategory(txn)) return true;
    if (!offeredCategories(record.categories).some((c) => c.id === payload.value)) return true;
    await deps.reclassify(event.userId, txn.id, payload.value);
    return true;
  };
}
