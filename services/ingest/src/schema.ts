import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { serviceSchema } from "@my-wife/service-kit";

const schema = serviceSchema("ingest");

/** One row per inbound message. Mail text is only in `raw_email`, encrypted. */
export const receipt = schema.table(
  "receipt",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    state: text("state").notNull(),
    messageId: text("message_id"),
    sender: text("sender"),
    sizeBytes: integer("size_bytes").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    dkimResult: text("dkim_result").notNull(),
    rejectReason: text("reject_reason"),
    fingerprint: text("fingerprint"),
    templateId: text("template_id"),
    templateVersion: integer("template_version"),
    bankTransactionRef: text("bank_transaction_ref"),
    fields: jsonb("fields"),
    pairKey: text("pair_key"),
    pairedReceiptId: text("paired_receipt_id"),
    senderKey: text("sender_key"),
    source: text("source"),
    llmRead: jsonb("llm_read"),
    steps: jsonb("steps"),
    readAttempts: integer("read_attempts"),
    /** Whether the receipt still exposes its archived mail (`ReceiptRecord.mail`). */
    mailKept: boolean("mail_kept").notNull(),
    /** The event announcing this receipt while it is still unpublished. */
    pendingEvent: jsonb("pending_event"),
    /** Insertion order: "the latest receipt of a purchase". */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  },
  (t) => [
    index("receipt_user_message_idx").on(t.userId, t.messageId),
    // Dedupe key: one parsed receipt per (user, bank transaction reference).
    uniqueIndex("receipt_parsed_ref_uq")
      .on(t.userId, t.bankTransactionRef)
      .where(sql`${t.state} = 'parsed'`),
    index("receipt_user_pair_key_idx").on(t.userId, t.pairKey),
  ],
);

/** `payload` is the sealed subject and body; `key_id` names the key that sealed it. */
export const rawEmail = schema.table("raw_email", {
  receiptId: text("receipt_id").primaryKey(),
  userId: text("user_id").notNull(),
  messageId: text("message_id"),
  sender: text("sender"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  dkimResult: text("dkim_result").notNull(),
  keyId: text("key_id").notNull(),
  payload: text("payload").notNull(),
});
