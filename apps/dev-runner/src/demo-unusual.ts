import {
  DEMO_TEMPLATE_RECEIPT_ID,
  demoBalanceSnapshots,
  type MemorySampleBudgetStore,
} from "@my-wife/budget";
import type { MemoryIngestStore } from "@my-wife/ingest";

type BudgetRecord = NonNullable<Awaited<ReturnType<MemorySampleBudgetStore["find"]>>>;

/**
 * Ingest's copy of the receipt of a new bank email layout that waits for the user (MW-493): the
 * read is verified and kept in `needs_confirmation`, never booked. The facts are the ones budget
 * holds for the same receipt, and each appears verbatim in the made-up mail. Idempotent.
 */
export async function seedDemoTemplateReceipt(deps: {
  store: MemoryIngestStore;
  userId: string;
  record: BudgetRecord;
  now: Date;
}): Promise<void> {
  const { store, userId, record, now } = deps;
  const facts = record.heldReceipts?.find((h) => h.receiptId === DEMO_TEMPLATE_RECEIPT_ID)?.facts;
  if (!facts || (await store.findById(DEMO_TEMPLATE_RECEIPT_ID))) return;
  const amount = facts.amountVnd.toLocaleString("en-US");
  const time = facts.occurredAt;
  const fields = { ...facts, currency: "VND" };
  await store.save({
    id: DEMO_TEMPLATE_RECEIPT_ID,
    userId,
    state: "needs_confirmation",
    messageId: null,
    sender: null,
    // A learned template needs both once the user accepts the read.
    senderKey: "demo-bank",
    fingerprint: "demo-template-layout",
    sizeBytes: 0,
    receivedAt: now.toISOString(),
    dkimResult: "pass",
    source: "llm",
    mail: {
      subject: "Demo bank notice",
      body: `Amount: -${amount} VND\nRef: ${facts.bankTransactionRef}\nTime: ${time}\nNote: ${facts.memo}`,
    },
    llmRead: {
      fields,
      raw: { amount, ref: facts.bankTransactionRef, time },
      parserData: {
        amountLabel: "Amount",
        direction: "out",
        refLabel: "Ref",
        timeLabel: "Time",
        accountLabel: "Account",
        memoLabel: "Note",
        utcOffsetMinutes: 0,
      },
      confidence: 0.9,
    },
  });
}

/**
 * Ingest's copy of the open unknown receipt (MW-414): the unusual list opens it by id, so ingest
 * must know the mail. It keeps the facts budget holds for the same receipt, parsed, never waiting
 * for a confirmation of its own. Idempotent.
 */
export async function seedDemoUnknownReceipt(deps: {
  store: MemoryIngestStore;
  userId: string;
  record: BudgetRecord;
  now: Date;
}): Promise<void> {
  const { store, userId, record, now } = deps;
  const anomaly = record.anomalies.find((a) => a.kind === "unknown_receipt");
  if (!anomaly || (await store.findById(anomaly.receiptId))) return;
  const facts = anomaly.receipt;
  const amount = facts.amountVnd.toLocaleString("en-US");
  await store.save({
    id: anomaly.receiptId,
    userId,
    state: "parsed",
    messageId: null,
    sender: null,
    sizeBytes: 0,
    receivedAt: now.toISOString(),
    dkimResult: "pass",
    source: "llm",
    bankTransactionRef: facts.bankTransactionRef,
    fields: { ...facts, currency: "VND" },
    mail: {
      subject: "Demo bank notice",
      body: `Amount: -${amount} VND\nRef: ${facts.bankTransactionRef}\nTime: ${facts.occurredAt}`,
    },
  });
}

/**
 * Submits the two balances of the demo's weekly balance check to the running budget service, so
 * the check opens the missing receipt row (MW-493). The gap lives in the memory of the service.
 */
export async function submitDemoBalanceSnapshots(deps: {
  budgetUrl: string;
  userId: string;
  record: BudgetRecord;
  now: Date;
}): Promise<void> {
  for (const snapshot of demoBalanceSnapshots(deps.record, deps.now)) {
    const res = await fetch(`${deps.budgetUrl}/budget/balance-snapshots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": deps.userId },
      body: JSON.stringify(snapshot),
    });
    if (!res.ok) throw new Error(`demo balance snapshot refused: HTTP ${res.status}`);
  }
}
