/**
 * PostgreSQL store of receipts and their archived mail (spec 11, section 4). Every statement
 * runs as `ingest_app` scoped to one user. Two lookups have no user: by receipt id, which may
 * read only that row, and the unpublished events, which may read only rows that owe one. Mail text is stored sealed and is never logged.
 */
import { and, asc, desc, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { EventEnvelope } from "@my-wife/contracts";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { createDb } from "@my-wife/service-kit";
import { createDrizzleForwardingStores, scoped, type Tx } from "./drizzle-forwarding";
import { createDrizzleTemplateStore } from "./drizzle-templates";
import { migrate } from "./migrate";
import { rawEmail, receipt } from "./schema";
import { open, seal, type Keyring } from "./sealed";
import { USER_REJECTED, type IngestStore, type RawMail, type ReceiptRecord } from "./store";

const bindingOf = (userId: string, receiptId: string) => `${userId}:${receiptId}`;

/** The columns of an absent property are null, so a replaced record loses it. */
const toRow = (r: ReceiptRecord) => ({
  id: r.id,
  userId: r.userId,
  state: r.state,
  messageId: r.messageId,
  sender: r.sender,
  sizeBytes: r.sizeBytes,
  receivedAt: new Date(r.receivedAt),
  dkimResult: r.dkimResult,
  rejectReason: r.rejectReason ?? null,
  fingerprint: r.fingerprint ?? null,
  senderKey: r.senderKey ?? null,
  source: r.source ?? null,
  llmRead: r.llmRead ?? null,
  steps: r.steps ?? null,
  readAttempts: r.readAttempts ?? null,
  templateId: r.templateId ?? null,
  templateVersion: r.templateVersion ?? null,
  bankTransactionRef: r.bankTransactionRef ?? null,
  fields: r.fields ?? null,
  pairKey: r.pairKey ?? null,
  pairedReceiptId: r.pairedReceiptId ?? null,
  testRead: r.testRead ?? false,
  mailKept: r.mail !== undefined,
  pendingEvent: r.pendingEvent ?? null,
});

function toRecord(row: typeof receipt.$inferSelect): ReceiptRecord {
  const { id, userId, state, messageId, sender, sizeBytes, receivedAt, dkimResult } = row;
  const { mailKept: _kept, seq: _seq, testRead, ...all } = row;
  const present = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null));
  return {
    ...present,
    ...(testRead ? { testRead } : {}),
    id,
    userId,
    state: state as ReceiptRecord["state"],
    messageId,
    sender,
    sizeBytes,
    receivedAt: receivedAt.toISOString(),
    dkimResult: dkimResult as ReceiptRecord["dkimResult"],
  };
}

/** Without a keyring no mail can be stored or read; receipts without mail still can. */
export function createDrizzleReceiptStore(db: NodePgDatabase, ring?: Keyring): IngestStore {
  const within = scoped(db);
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    within("app.user_id", userId, fn);
  const keys = () => {
    if (!ring) throw new Error("SECRETS_MASTER_KEY is not set: mail cannot be stored or read");
    return ring;
  };

  const writeMail = async (tx: Tx, mail: RawMail) => {
    const { subject, body, receivedAt, ...meta } = mail;
    const sealed = seal(
      JSON.stringify({ subject, body }),
      keys(),
      bindingOf(mail.userId, mail.receiptId),
    );
    const values = { ...meta, receivedAt: new Date(receivedAt), ...sealed };
    await tx
      .insert(rawEmail)
      .values(values)
      .onConflictDoUpdate({ target: rawEmail.receiptId, set: values });
  };

  const readMail = async (tx: Tx, userId: string, receiptId: string): Promise<RawMail | null> => {
    const [row] = await tx
      .select()
      .from(rawEmail)
      .where(and(eq(rawEmail.userId, userId), eq(rawEmail.receiptId, receiptId)));
    if (!row) return null;
    const { keyId, payload, receivedAt, dkimResult, ...meta } = row;
    const text = JSON.parse(open({ keyId, payload }, keys(), bindingOf(userId, receiptId))) as {
      subject: string;
      body: string;
    };
    return {
      ...meta,
      receivedAt: receivedAt.toISOString(),
      dkimResult: dkimResult as RawMail["dkimResult"],
      ...text,
    };
  };

  const withMail = async (tx: Tx, row: typeof receipt.$inferSelect | undefined) => {
    if (!row) return null;
    const record = toRecord(row);
    if (!row.mailKept) return record;
    const mail = await readMail(tx, row.userId, row.id);
    return mail ? { ...record, mail: { subject: mail.subject, body: mail.body } } : record;
  };

  /** The first or the latest inserted receipt of the user that matches. */
  const findOne = (
    userId: string,
    column: "bankTransactionRef" | "pairKey",
    value: string,
    states: ReceiptRecord["state"][],
    order: typeof asc,
  ) =>
    asUser(userId, async (tx) => {
      const [row] = await tx
        .select()
        .from(receipt)
        .where(
          and(
            eq(receipt.userId, userId),
            eq(receipt[column], value),
            inArray(receipt.state, states),
          ),
        )
        .orderBy(order(receipt.seq))
        .limit(1);
      return withMail(tx, row);
    });

  const testReads = (userId: string) => and(eq(receipt.userId, userId), eq(receipt.testRead, true));

  return {
    findByMessageId: (userId, messageId) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(receipt)
          .where(
            and(
              eq(receipt.userId, userId),
              eq(receipt.messageId, messageId),
              or(
                inArray(receipt.state, ["parsed", "duplicate"]),
                and(
                  eq(receipt.state, "needs_confirmation"),
                  sql`${receipt.steps} @> '[{"step":"fingerprint","outcome":"unknown"}]'::jsonb`,
                ),
                eq(receipt.testRead, true),
                eq(receipt.rejectReason, USER_REJECTED),
              ),
            ),
          )
          .orderBy(desc(receipt.testRead), asc(receipt.seq))
          .limit(1);
        return withMail(tx, row);
      }),
    findTestReadByRef: (userId, ref) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(receipt)
          .where(and(testReads(userId), eq(receipt.bankTransactionRef, ref)));
        return withMail(tx, row);
      }),
    listTestReadRefs: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select({ ref: receipt.bankTransactionRef })
          .from(receipt)
          .where(testReads(userId));
        return rows.flatMap(({ ref }) => (ref ? [ref] : []));
      }),
    findParsedByRef: (userId, ref) => findOne(userId, "bankTransactionRef", ref, ["parsed"], asc),
    findHeldByPairKey: (userId, pairKey) => findOne(userId, "pairKey", pairKey, ["parsing"], desc),
    findParsedByPairKey: (userId, pairKey) => findOne(userId, "pairKey", pairKey, ["parsed"], desc),
    async findById(receiptId) {
      const owner = await within("app.receipt_id", receiptId, async (tx) => {
        const [row] = await tx
          .select({ userId: receipt.userId })
          .from(receipt)
          .where(eq(receipt.id, receiptId));
        return row?.userId;
      });
      if (owner === undefined) return null;
      return asUser(owner, async (tx) => {
        const [row] = await tx.select().from(receipt).where(eq(receipt.id, receiptId));
        return withMail(tx, row);
      });
    },
    async save(record) {
      const values = toRow(record);
      await asUser(record.userId, async (tx) => {
        await tx.insert(receipt).values(values).onConflictDoUpdate({
          target: receipt.id,
          set: values,
        });
        if (!record.mail) return;
        const { id: receiptId, userId, messageId, sender } = record;
        const { receivedAt, sizeBytes, dkimResult } = record;
        await writeMail(tx, {
          receiptId,
          userId,
          messageId,
          sender,
          receivedAt,
          sizeBytes,
          dkimResult,
          ...record.mail,
        });
      });
    },
    async listPendingEvents() {
      const rows = await within("app.outbox", "pending", (tx) =>
        tx
          .select({ userId: receipt.userId, receiptId: receipt.id, event: receipt.pendingEvent })
          .from(receipt)
          .where(isNotNull(receipt.pendingEvent))
          .orderBy(asc(receipt.seq)),
      );
      return rows.map((row) => ({ ...row, event: row.event as EventEnvelope }));
    },
    async clearPendingEvent(userId, receiptId, eventId) {
      await asUser(userId, async (tx) => {
        await tx
          .update(receipt)
          .set({ pendingEvent: null })
          .where(
            and(
              eq(receipt.userId, userId),
              eq(receipt.id, receiptId),
              sql`${receipt.pendingEvent}->>'id' = ${eventId}`,
            ),
          );
      });
    },
    async listMailOwners() {
      const rows = await within("app.mail_retention", "sweep", (tx) =>
        tx.selectDistinct({ userId: rawEmail.userId }).from(rawEmail),
      );
      return rows.map((r) => r.userId);
    },
    deleteMailReceivedBefore: (userId, cutoff) =>
      asUser(userId, async (tx) => {
        const gone = await tx
          .delete(rawEmail)
          .where(and(eq(rawEmail.userId, userId), lt(rawEmail.receivedAt, cutoff)))
          .returning({ receiptId: rawEmail.receiptId });
        const ids = gone.map((g) => g.receiptId);
        if (ids.length > 0) {
          await tx
            .update(receipt)
            .set({ mailKept: false })
            .where(and(eq(receipt.userId, userId), inArray(receipt.id, ids)));
        }
        return ids.length;
      }),
    saveRawMail: (mail) => asUser(mail.userId, (tx) => writeMail(tx, mail)),
    findRawMail: (userId, receiptId) => asUser(userId, (tx) => readMail(tx, userId, receiptId)),
  };
}

/** All persistent stores of a deployed `ingest` service; applies the migrations first. */
export async function openIngestStores(databaseUrl: string, ring?: Keyring) {
  const database = createDb(databaseUrl);
  await migrate(database.db);
  return {
    ...createDrizzleForwardingStores(database.db),
    receipts: createDrizzleReceiptStore(database.db, ring),
    templates: createDrizzleTemplateStore(database.db),
    close: database.close,
  };
}
