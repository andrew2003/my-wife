import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createMailauthVerifier } from "../src/dkim";
import { openIngestStores } from "../src/drizzle-receipts";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { purgeExpiredMail } from "../src/retention";
import { parseKeyring } from "../src/sealed";
import type { ReceiptRecord } from "../src/store";
import { BASIC_BANK_TEMPLATE, fingerprintTemplate } from "../src/templates";
import {
  BANK_ADDRESS,
  BANK_DOMAIN,
  buildMail,
  DEBIT_BODY,
  SUBJECT,
  testResolver,
} from "./fixtures";

const url = process.env.DATABASE_URL;
const NOW = new Date("2026-11-26T04:00:00.000Z");
const ring = parseKeyring({ currentKeyId: "k1", masterKey: randomBytes(32).toString("base64") });
const UNKNOWN_BODY = "A layout nobody knows\r\nPaid: 42,000 VND";
// This file's own users: other persistence tests share the database.
const USER = "rp-user-1";
const OTHER = "rp-user-2";

const record = (over: Partial<ReceiptRecord> = {}): ReceiptRecord => ({
  id: "rp-r1",
  userId: USER,
  state: "needs_confirmation",
  messageId: "<x@bank.test>",
  sender: BANK_ADDRESS,
  sizeBytes: 512,
  receivedAt: NOW.toISOString(),
  dkimResult: "pass",
  ...over,
});

const fields = {
  bankTransactionRef: "RPREF1",
  bankAccountHint: "1234",
  direction: "out" as const,
  amountVnd: 150000,
  currency: "VND",
  counterparty: null,
  memo: "lunch",
  occurredAt: "2026-11-26T03:15:30.000Z",
};

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("receipts and raw mail (PostgreSQL)", () => {
  const admin = async <T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>) => {
    const handle = createDb(url!);
    try {
      return await fn(handle.db);
    } finally {
      await handle.close();
    }
  };
  const clear = () =>
    admin(async (db) => {
      await db.execute(sql.raw("DELETE FROM ingest.raw_email WHERE user_id LIKE 'rp-%'"));
      await db.execute(sql.raw("DELETE FROM ingest.receipt WHERE user_id LIKE 'rp-%'"));
    });
  beforeAll(async () => {
    await (await openIngestStores(url!, ring)).close();
    await clear();
  });
  afterAll(clear);

  let seq = 0;
  const pipeline = (store: PipelineDeps["store"], events: EventEnvelope[]): PipelineDeps => ({
    store,
    verifyDkim: createMailauthVerifier(testResolver),
    users: { resolve: async () => ({ userId: USER, emailConsent: true }) },
    senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
    templates: [
      {
        ...BASIC_BANK_TEMPLATE,
        senderKey: "bank",
        fingerprint: fingerprintTemplate({
          sender: BANK_ADDRESS,
          subject: SUBJECT,
          body: DEBIT_BODY,
        }),
      },
    ],
    publish: async (e) => void events.push(e),
    newId: () => `rp-id-${++seq}`,
    settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
  });
  const run = (deps: PipelineDeps, raw: Buffer) =>
    processInbound({ toAddress: "u-tok@in.example.test", raw }, deps, NOW);

  it("keeps the receipt, the raw mail and the duplicate history across a restart", async () => {
    const debit = await buildMail({ messageId: "rp1@bank.test" });
    const unknown = await buildMail({ messageId: "rp2@bank.test", body: UNKNOWN_BODY });
    const first = await openIngestStores(url!, ring);
    const booked = await run(pipeline(first.receipts, []), debit);
    const waiting = await run(pipeline(first.receipts, []), unknown);
    expect(booked.state).toBe("parsed");
    expect(waiting.state).toBe("needs_confirmation");
    if (booked.state === "unknown_address" || waiting.state === "unknown_address") return;
    await first.close();

    const second = await openIngestStores(url!, ring);
    const store = second.receipts;
    expect(await store.findById(booked.receiptId)).toMatchObject({
      userId: USER,
      state: "parsed",
      receivedAt: NOW.toISOString(),
      fields: { amountVnd: 150000, bankTransactionRef: "FT26330ABC123" },
    });
    // A parsed receipt does not expose its mail, but the mail is archived.
    expect((await store.findById(booked.receiptId))?.mail).toBeUndefined();
    const raw = await store.findRawMail(USER, booked.receiptId);
    expect(raw).toMatchObject({
      messageId: "<rp1@bank.test>",
      sender: BANK_ADDRESS,
      receivedAt: NOW.toISOString(),
      dkimResult: "pass",
      subject: SUBJECT,
    });
    expect(raw?.body).toContain("Debit: 150,000 VND");
    expect((await store.findById(waiting.receiptId))?.mail?.body).toContain("Paid: 42,000 VND");

    const events: EventEnvelope[] = [];
    const deps = pipeline(store, events);
    expect((await run(deps, debit)).state).toBe("duplicate");
    const sameRef = await buildMail({ messageId: "rp3@bank.test" });
    expect((await run(deps, sameRef)).state).toBe("duplicate");
    expect(events).toEqual([]);
    await second.close();
  });

  it("round-trips every field of a receipt and finds the latest of a purchase", async () => {
    const full = record({
      state: "needs_confirmation",
      fingerprint: "abc",
      senderKey: "bank",
      source: "llm",
      llmRead: {
        fields,
        raw: { amount: "150,000", ref: "RPREF1", time: "26/11/2026 10:15:30" },
        parserData: {
          amountLabel: "debit",
          direction: "out",
          refLabel: "ref",
          timeLabel: "time",
          accountLabel: "account",
          utcOffsetMinutes: 420,
        },
        confidence: 0.91,
      },
      steps: [{ step: "read", outcome: "requested", at: NOW.toISOString() }],
      readAttempts: 1,
      mail: { subject: "s", body: "b" },
    });
    const first = await openIngestStores(url!, ring);
    await first.receipts.save(full);
    for (const id of ["rp-held-1", "rp-held-2"])
      await first.receipts.save(record({ id, state: "parsing", pairKey: "1234|a1", fields }));
    await first.close();

    const second = await openIngestStores(url!, ring);
    const store = second.receipts;
    expect(await store.findById("rp-r1")).toEqual(full);
    expect((await store.findHeldByPairKey(USER, "1234|a1"))?.id).toBe("rp-held-2");
    expect(await store.findHeldByPairKey(OTHER, "1234|a1")).toBeNull();

    // Consuming and booking: the same id is replaced, and the kept mail is dropped from the view.
    const { mail: _mail, llmRead: _read, ...rest } = full;
    const parsed = {
      ...rest,
      state: "parsed" as const,
      fields,
      bankTransactionRef: "RPREF1",
      templateId: "t1",
      templateVersion: 2,
      pairKey: "1234|b2",
      pairedReceiptId: "rp-held-1",
    };
    await store.save(parsed);
    expect(await store.findById("rp-r1")).toEqual(parsed);
    expect((await store.findParsedByRef(USER, "RPREF1"))?.id).toBe("rp-r1");
    expect((await store.findParsedByPairKey(USER, "1234|b2"))?.id).toBe("rp-r1");
    expect((await store.findByMessageId(USER, "<x@bank.test>"))?.id).toBe("rp-r1");
    // One parsed receipt per user and bank reference, whatever races.
    await expect(store.save({ ...parsed, id: "rp-twin" })).rejects.toThrow();
    await second.close();
  });

  it("keeps an owed event across a restart until it is marked published", async () => {
    const debit = await buildMail({
      messageId: "rp-owed@bank.test",
      body: DEBIT_BODY.replace("FT26330ABC123", "RPOWED1"),
    });
    const first = await openIngestStores(url!, ring);
    const failing = pipeline(first.receipts, []);
    failing.publish = async () => {
      throw new Error("bus down");
    };
    await expect(run(failing, debit)).rejects.toThrow("bus down");
    await first.close();

    const second = await openIngestStores(url!, ring);
    const store = second.receipts;
    const mine = async () =>
      (await store.listPendingEvents()).filter((p) => p.userId.startsWith("rp-"));
    const [owed] = await mine();
    expect(owed).toMatchObject({ userId: USER, event: { type: "receipt.parsed" } });
    // Neither another user nor another event id can clear it.
    await store.clearPendingEvent(OTHER, owed!.receiptId, owed!.event.id);
    await store.clearPendingEvent(USER, owed!.receiptId, "some-other-event");
    expect(await mine()).toHaveLength(1);

    const events: EventEnvelope[] = [];
    expect((await run(pipeline(store, events), debit)).state).toBe("duplicate");
    expect(events).toEqual([owed!.event]);
    expect(await mine()).toEqual([]);
    expect((await store.findById(owed!.receiptId))?.pendingEvent).toBeUndefined();
    await second.close();
  });

  it("remembers a test transaction across a restart, whatever its state", async () => {
    const first = await openIngestStores(url!, ring);
    const test = record({
      id: "rp-test",
      messageId: "<rp-test@bank.test>",
      testRead: true,
      bankTransactionRef: "RPTEST1",
      fields: { ...fields, bankTransactionRef: "RPTEST1" },
    });
    await first.receipts.save(test);
    await first.close();

    const second = await openIngestStores(url!, ring);
    const store = second.receipts;
    expect(await store.findById("rp-test")).toEqual(test);
    expect((await store.findTestReadByRef(USER, "RPTEST1"))?.id).toBe("rp-test");
    expect((await store.findByMessageId(USER, "<rp-test@bank.test>"))?.id).toBe("rp-test");
    expect(await store.listTestReadRefs(USER)).toEqual(["RPTEST1"]);
    expect(await store.findTestReadByRef(OTHER, "RPTEST1")).toBeNull();
    expect(await store.listTestReadRefs(OTHER)).toEqual([]);
    // One test receipt per user and bank reference, whatever races.
    await expect(store.save({ ...test, id: "rp-test-twin" })).rejects.toThrow();
    await second.close();
  });

  it("still knows a mail the user rejected after a restart", async () => {
    const first = await openIngestStores(url!, ring);
    const rejected = record({
      id: "rp-user-rejected",
      state: "rejected",
      messageId: "<rp-rejected@bank.test>",
      rejectReason: "user_rejected",
    });
    await first.receipts.save(rejected);
    await first.receipts.save(
      record({
        id: "rp-forged",
        state: "rejected",
        messageId: "<rp-forged@bank.test>",
        rejectReason: "dkim_invalid",
      }),
    );
    await first.close();

    const second = await openIngestStores(url!, ring);
    const store = second.receipts;
    expect((await store.findByMessageId(USER, "<rp-rejected@bank.test>"))?.id).toBe(rejected.id);
    // A rejected forgery must not block the genuine mail.
    expect(await store.findByMessageId(USER, "<rp-forged@bank.test>")).toBeNull();
    await second.close();
  });

  it("isolates users in every lookup and with row-level security", async () => {
    const stores = await openIngestStores(url!, ring);
    const store = stores.receipts;
    const mine = record({ id: "rp-iso", state: "parsed", bankTransactionRef: "RPISO" });
    await store.save({ ...mine, mail: { subject: "s", body: "b" } });
    expect(await store.findByMessageId(OTHER, "<x@bank.test>")).toBeNull();
    expect(await store.findParsedByRef(OTHER, "RPISO")).toBeNull();
    expect(await store.findRawMail(OTHER, "rp-iso")).toBeNull();
    // The same id cannot be taken over by another user.
    await expect(store.save({ ...mine, userId: OTHER })).rejects.toThrow();
    await stores.close();

    for (const table of ["receipt", "raw_email"]) {
      for (const user of ["somebody-else", ""]) {
        const seen = await admin((db) =>
          db.transaction(async (tx) => {
            await tx.execute(sql.raw("SET LOCAL ROLE ingest_app"));
            await tx.execute(sql`SELECT set_config('app.user_id', ${user}, true)`);
            return (await tx.execute(sql.raw(`SELECT * FROM ingest.${table}`))).rows;
          }),
        );
        expect(seen).toEqual([]);
      }
    }
  });

  it("stores the mail encrypted and needs the key to keep or read it", async () => {
    const stores = await openIngestStores(url!, ring);
    await stores.receipts.save(
      record({ id: "rp-enc", mail: { subject: "secret subject", body: "secret body" } }),
    );
    await stores.close();
    const rows = await admin(
      async (db) =>
        (
          await db.execute(
            sql.raw(
              "SELECT row_to_json(e)::text || row_to_json(r)::text AS row FROM ingest.raw_email e " +
                "JOIN ingest.receipt r ON r.id = e.receipt_id WHERE e.receipt_id = 'rp-enc'",
            ),
          )
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("secret");

    const keyless = await openIngestStores(url!);
    await expect(
      keyless.receipts.save(record({ id: "rp-none", mail: { subject: "s", body: "b" } })),
    ).rejects.toThrow("SECRETS_MASTER_KEY");
    expect(await keyless.receipts.findById("rp-none")).toBeNull();
    await expect(keyless.receipts.findRawMail(USER, "rp-enc")).rejects.toThrow();
    await keyless.close();
  });
});

describe.skipIf(!url)("mail retention (PostgreSQL)", () => {
  it("deletes expired mail text, keeps the receipt and the newer mail", async () => {
    const stores = await openIngestStores(url!, ring);
    const store = stores.receipts;
    const OLD = "rr-old";
    const NEW = "rr-new";
    const day = 86_400_000;
    for (const [id, age] of [
      [OLD, 100],
      [NEW, 10],
    ] as const) {
      const receivedAt = new Date(NOW.getTime() - age * day).toISOString();
      await store.save(
        record({
          id,
          userId: "rr-user",
          state: "parsed",
          receivedAt,
          bankTransactionRef: `RR-${id}`,
          mail: { subject: "Debit", body: "Paid 1 VND" },
        }),
      );
    }
    expect(await store.listMailOwners()).toContain("rr-user");
    expect(await purgeExpiredMail({ store }, NOW)).toMatchObject({ failed: 0 });
    expect(await store.findRawMail("rr-user", OLD)).toBeNull();
    expect(await store.findRawMail("rr-user", NEW)).not.toBeNull();
    const kept = await store.findById(OLD);
    expect(kept).toMatchObject({ state: "parsed", bankTransactionRef: `RR-${OLD}` });
    expect(kept?.mail).toBeUndefined();
    await stores.close();
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM ingest.raw_email WHERE user_id = 'rr-user'"));
    await handle.db.execute(sql.raw("DELETE FROM ingest.receipt WHERE user_id = 'rr-user'"));
    await handle.close();
  });
});
