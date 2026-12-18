import type { EventEnvelope, ReceiptState } from "@my-wife/contracts";
import type { VerifiedRead } from "./learning";
import type { ParsedFields } from "./templates";
import type { StepRecord } from "./unknown-pipeline";

/** The mail of an accepted bank message as it arrived, archived beside its receipt. */
export type RawMail = {
  receiptId: string;
  userId: string;
  messageId: string | null;
  sender: string | null;
  receivedAt: string;
  sizeBytes: number;
  dkimResult: "pass" | "fail" | "none";
  subject: string;
  body: string;
};

/** `rejectReason` of a model read the user rejected; unlike a refused mail it stays known. */
export const USER_REJECTED = "user_rejected";

/** Receipt metadata and normalized facts. */
export type ReceiptRecord = {
  id: string;
  userId: string;
  state: ReceiptState;
  messageId: string | null;
  sender: string | null;
  sizeBytes: number;
  receivedAt: string;
  dkimResult: "pass" | "fail" | "none";
  rejectReason?: string;
  fingerprint?: string;
  /** Key of the mapped bank sender; set with the fingerprint for an unknown layout. */
  senderKey?: string;
  /** Where the booked fields came from; the first confirmed read is `llm`. */
  source?: "parser" | "llm";
  /** A model read that passed verification, waiting for the user to confirm it. */
  llmRead?: VerifiedRead;
  /** Audit trace of the unknown-receipt pipeline steps this receipt has been through. */
  steps?: StepRecord[];
  /** Model reads of this mail that failed verification. */
  readAttempts?: number;
  templateId?: string;
  templateVersion?: number;
  bankTransactionRef?: string;
  fields?: ParsedFields;
  /** Foreign-card purchase key shared by an authorization and its debit. */
  pairKey?: string;
  /** Set on a consumed authorization: the debit receipt it was paired with. */
  pairedReceiptId?: string;
  /** Read as the test transaction of an account: its mail and reference are never used again. */
  testRead?: boolean;
  /**
   * Subject and text body, set only for a mail with an unknown layout so the ai service can
   * read it (template.read_requested). Never set for parsed or rejected receipts. A persistent
   * store keeps it encrypted, in the raw mail archive.
   */
  mail?: { subject: string; body: string };
  /** The event announcing this receipt, kept until it has been published. */
  pendingEvent?: EventEnvelope;
};

/**
 * An unknown-layout mail that waits for a model read or the user. A redelivery of it must not
 * make a second receipt. A parsed receipt kept as `needs_confirmation` only so a failed
 * announcement can be retried carries no such step, so a redelivery still answers it.
 */
export const isWaitingUnknown = (r: ReceiptRecord): boolean =>
  r.state === "needs_confirmation" &&
  !r.testRead &&
  (r.steps ?? []).some((s) => s.step === "fingerprint" && s.outcome === "unknown");

export type PendingEvent = { userId: string; receiptId: string; event: EventEnvelope };

/**
 * Persistence port. The PostgreSQL implementation backs `findParsedByRef` with a unique index
 * on (user_id, bank_transaction_ref) for parsed receipts so concurrent mails cannot both reach
 * `parsed`.
 */
export interface IngestStore {
  /**
   * Must match only `parsed`, an unknown-layout mail waiting for the user, `duplicate`, test-read or user-rejected receipts, never a mail
   * that was refused. A test-read receipt wins over the others.
   */
  findByMessageId(userId: string, messageId: string): Promise<ReceiptRecord | null>;
  findParsedByRef(userId: string, bankTransactionRef: string): Promise<ReceiptRecord | null>;
  /** The receipt of this reference that was read as a test transaction, whatever its state. */
  findTestReadByRef(userId: string, bankTransactionRef: string): Promise<ReceiptRecord | null>;
  /** The bank references of the user's test transactions. */
  listTestReadRefs(userId: string): Promise<string[]>;
  /** Latest held foreign-card authorization (state `parsing`) of the purchase, if any. */
  findHeldByPairKey(userId: string, pairKey: string): Promise<ReceiptRecord | null>;
  /** Latest `parsed` receipt carrying the purchase key, if any. */
  findParsedByPairKey(userId: string, pairKey: string): Promise<ReceiptRecord | null>;
  /** Receipt by id, whoever owns it; callers must check `userId`. */
  findById(receiptId: string): Promise<ReceiptRecord | null>;
  /** Inserts the record, or replaces the one with the same id. */
  save(record: ReceiptRecord): Promise<void>;
  /** Events not yet published, of every user, in the order the receipts were stored. */
  listPendingEvents(): Promise<PendingEvent[]>;
  /** Marks this event published; another user or a newer event of the receipt is untouched. */
  clearPendingEvent(userId: string, receiptId: string, eventId: string): Promise<void>;
  /** Archives the mail of a receipt, or replaces the one of the same receipt. */
  saveRawMail(mail: RawMail): Promise<void>;
  /** The archived mail of a receipt of this user; it outlives `ReceiptRecord.mail`. */
  findRawMail(userId: string, receiptId: string): Promise<RawMail | null>;
  /** Users who have archived mail, for the retention cleanup. */
  listMailOwners(): Promise<string[]>;
  /**
   * Deletes the archived subject and body of this user's mail received before `cutoff`; the
   * receipts stay. Returns how many mails were deleted.
   */
  deleteMailReceivedBefore(userId: string, cutoff: Date): Promise<number>;
}

export class MemoryIngestStore implements IngestStore {
  private readonly records: ReceiptRecord[] = [];
  private readonly rawMails = new Map<string, RawMail>();

  async saveRawMail(mail: RawMail) {
    this.rawMails.set(mail.receiptId, { ...mail });
  }

  async findRawMail(userId: string, receiptId: string) {
    const mail = this.rawMails.get(receiptId);
    return mail && mail.userId === userId ? { ...mail } : null;
  }

  async listMailOwners() {
    return [...new Set([...this.rawMails.values()].map((m) => m.userId))];
  }

  async deleteMailReceivedBefore(userId: string, cutoff: Date) {
    const expired = [...this.rawMails.values()].filter(
      (m) => m.userId === userId && Date.parse(m.receivedAt) < cutoff.getTime(),
    );
    for (const { receiptId } of expired) {
      this.rawMails.delete(receiptId);
      const at = this.records.findIndex((r) => r.id === receiptId);
      const record = this.records[at];
      if (record?.mail) {
        const { mail: _deleted, ...rest } = record;
        this.records[at] = rest;
      }
    }
    return expired.length;
  }

  async findByMessageId(userId: string, messageId: string) {
    // A rejected forgery must not block the genuine mail.
    const matches = this.records.filter(
      (r) =>
        r.userId === userId &&
        r.messageId === messageId &&
        (r.testRead ||
          r.state === "parsed" ||
          isWaitingUnknown(r) ||
          r.state === "duplicate" ||
          r.rejectReason === USER_REJECTED),
    );
    return matches.find((r) => r.testRead) ?? matches[0] ?? null;
  }

  private testReads(userId: string) {
    return this.records.filter((r) => r.userId === userId && r.testRead);
  }

  async findTestReadByRef(userId: string, ref: string) {
    return this.testReads(userId).find((r) => r.bankTransactionRef === ref) ?? null;
  }

  async listTestReadRefs(userId: string) {
    return this.testReads(userId).flatMap((r) =>
      r.bankTransactionRef ? [r.bankTransactionRef] : [],
    );
  }

  async findParsedByRef(userId: string, ref: string) {
    return (
      this.records.find(
        (r) => r.userId === userId && r.state === "parsed" && r.bankTransactionRef === ref,
      ) ?? null
    );
  }

  private latest(userId: string, pairKey: string, state: ReceiptState) {
    return (
      [...this.records]
        .reverse()
        .find((r) => r.userId === userId && r.state === state && r.pairKey === pairKey) ?? null
    );
  }

  async findHeldByPairKey(userId: string, pairKey: string) {
    return this.latest(userId, pairKey, "parsing");
  }

  async findParsedByPairKey(userId: string, pairKey: string) {
    return this.latest(userId, pairKey, "parsed");
  }

  async findById(receiptId: string) {
    return this.records.find((r) => r.id === receiptId) ?? null;
  }

  async save(record: ReceiptRecord) {
    const at = this.records.findIndex((r) => r.id === record.id);
    if (at >= 0) this.records[at] = { ...record };
    else this.records.push({ ...record });
  }

  async listPendingEvents() {
    return this.records.flatMap(({ userId, id: receiptId, pendingEvent: event }) =>
      event ? [{ userId, receiptId, event }] : [],
    );
  }

  async clearPendingEvent(userId: string, receiptId: string, eventId: string) {
    const at = this.records.findIndex((r) => r.id === receiptId && r.userId === userId);
    const record = this.records[at];
    if (record?.pendingEvent?.id !== eventId) return;
    const { pendingEvent: _published, ...rest } = record;
    this.records[at] = rest;
  }

  size(): number {
    return this.records.length;
  }
}
