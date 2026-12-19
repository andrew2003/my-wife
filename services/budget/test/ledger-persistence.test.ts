import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { openBudgetStore } from "../src/drizzle-ledger";
import { createPersistentBudgetStore, type LedgerRepository } from "../src/ledger-store";
import {
  createOnboardingHandler,
  type SampleBudgetRecord,
  type SampleBudgetStore,
} from "../src/onboarding";
import type { DeferredWeekClose } from "../src/overspend";

const NOW = new Date("2026-03-05T10:00:00.000Z");

/** Stands for the database: it keeps JSON text only, so no object survives a "restart". */
function memoryRepository() {
  const rows = new Map<string, string>();
  const deferred = new Map<string, string>();
  const read = (userId: string) => {
    const row = rows.get(userId);
    return row ? (JSON.parse(row) as SampleBudgetRecord) : undefined;
  };
  const repository: LedgerRepository = {
    read: async (userId) => read(userId),
    readAll: async () => [...rows.keys()].map((id) => read(id)!),
    insert: async (record) => {
      if (rows.has(record.userId)) return false;
      rows.set(record.userId, JSON.stringify(record));
      return true;
    },
    update: async (userId, change) => {
      const record = read(userId);
      const result = await change(record);
      if (record) rows.set(userId, JSON.stringify(record));
      return result;
    },
    deferWeekClose: async (d) => {
      if (!deferred.has(d.event.id)) deferred.set(d.event.id, JSON.stringify(d));
    },
    listDeferredWeekCloses: async () =>
      [...deferred.values()].map((d) => JSON.parse(d) as DeferredWeekClose),
    removeDeferredWeekClose: async (eventId) => void deferred.delete(eventId),
  };
  return repository;
}

const receipt = (userId: string, ref: string, amountVnd = 120_000) =>
  ({
    id: `ev-${ref}`,
    type: "receipt.parsed",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: {
      receiptId: `r-${ref}`,
      bankTransactionRef: ref,
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd,
      currency: "VND",
      counterparty: null,
      memo: "AN",
      occurredAt: NOW.toISOString(),
      source: "email",
      fxProvisional: false,
    },
  }) as unknown as EventEnvelope;

async function openCycle(store: SampleBudgetStore, userId: string) {
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `${userId}-id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const { cycle } = (await store.find(userId))!;
  await store.approveDraft(userId, cycle.id, "contract-1", NOW);
  await store.openIfFunded(userId, cycle.id, [], NOW);
  return cycle.id;
}

async function budgetApp(store: SampleBudgetStore, published: EventEnvelope[]) {
  const app = await createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => void published.push(e),
  });
  await app.ready();
  return app;
}

const booked = (record: SampleBudgetRecord, ref: string) => ({
  transactions: record.transactions.filter((t) => t.bankTransactionRef === ref),
  audit: record.audit.filter((a) => a.action === "transaction_recorded"),
});

/** `reopen` returns a store that shares nothing with the earlier ones but what was persisted. */
function restartCriterion(userId: string, reopen: () => Promise<SampleBudgetStore>) {
  it("keeps a booked expense and does not book the same receipt again", async () => {
    const first = await reopen();
    await openCycle(first, userId);
    const events: EventEnvelope[] = [];
    const before = await budgetApp(first, events);
    await before.onReceiptParsed(receipt(userId, "FT-LEDGER-1"));
    await before.close();
    expect(events.filter((e) => e.type === "txn.recorded")).toHaveLength(1);

    const second = await reopen();
    const kept = booked((await second.find(userId))!, "FT-LEDGER-1");
    expect(kept.transactions).toMatchObject([{ amountVnd: 120_000, announced: true }]);
    expect(kept.audit).toHaveLength(1);

    const again: EventEnvelope[] = [];
    const after = await budgetApp(second, again);
    await after.onReceiptParsed(receipt(userId, "FT-LEDGER-1"));
    await after.close();
    const final = booked((await second.find(userId))!, "FT-LEDGER-1");
    expect(final.transactions).toHaveLength(1);
    expect(final.audit).toHaveLength(1);
    expect(again.filter((e) => e.type === "txn.recorded")).toHaveLength(0);
  });
}

describe("persistent budget store", () => {
  const repository = memoryRepository();
  restartCriterion("u-restart", async () => createPersistentBudgetStore(repository));

  it("books a receipt once when it is delivered twice at the same time", async () => {
    const store = createPersistentBudgetStore(memoryRepository());
    await openCycle(store, "u-race");
    const events: EventEnvelope[] = [];
    const app = await budgetApp(store, events);
    await Promise.all([1, 2].map(() => app.onReceiptParsed(receipt("u-race", "FT-RACE"))));
    await app.close();
    expect(booked((await store.find("u-race"))!, "FT-RACE").transactions).toHaveLength(1);
  });

  it("keeps a held late receipt and its audit entry across a restart", async () => {
    const repo = memoryRepository();
    const store = createPersistentBudgetStore(repo);
    await openCycle(store, "u-held");
    await repo.update("u-held", async (r) => void (r!.cycle.state = "closed"));
    const app = await budgetApp(store, []);
    await app.onReceiptParsed(receipt("u-held", "FT-HELD"));
    await app.close();
    const kept = (await createPersistentBudgetStore(repo).find("u-held"))!;
    expect(kept.heldReceipts).toMatchObject([{ receiptId: "r-FT-HELD" }]);
    expect(kept.audit.filter((a) => a.action === "receipt_held")).toHaveLength(1);
  });

  it("keeps a deferred week close across a restart", async () => {
    const repo = memoryRepository();
    const deferred = {
      event: { id: "w1", userId: "u1", type: "week.closed" } as unknown as EventEnvelope,
      endsAt: NOW.toISOString(),
    };
    await createPersistentBudgetStore(repo).deferWeekClose(deferred);
    const second = createPersistentBudgetStore(repo);
    expect(await second.listDeferredWeekCloses()).toEqual([deferred]);
    await second.removeDeferredWeekClose("w1");
    expect(await createPersistentBudgetStore(repo).listDeferredWeekCloses()).toEqual([]);
  });

  it("gives the announcement claim to one caller only", async () => {
    const repo = memoryRepository();
    const store = createPersistentBudgetStore(repo);
    await openCycle(createPersistentBudgetStore(repo), "u-claim");
    await repo.update("u-claim", async (r) => void (r!.announced = false));
    const claims = await Promise.all([1, 2].map(() => store.claimAnnouncement("u-claim")));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("budget ledger (PostgreSQL)", () => {
  const users = ["pg-restart", "pg-other"];
  const closers: (() => Promise<void>)[] = [];
  const reopen = async () => {
    const opened = await openBudgetStore(url!);
    closers.push(opened.close);
    return opened.store;
  };
  const admin = async <T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>) => {
    const handle = createDb(url!);
    try {
      return await fn(handle.db);
    } finally {
      await handle.close();
    }
  };

  beforeAll(async () => {
    await reopen();
    await admin(async (db) => {
      for (const id of users) {
        await db.execute(sql`DELETE FROM budget.ledger WHERE user_id = ${id}`);
        await db.execute(sql`DELETE FROM budget.ledger_audit WHERE user_id = ${id}`);
      }
      await db.execute(sql`DELETE FROM budget.deferred_week_close WHERE user_id = 'pg-other'`);
    });
  });
  afterAll(async () => {
    for (const close of closers) await close();
  });

  restartCriterion("pg-restart", reopen);

  it("keeps the audit trail append-only and hides other users' rows", async () => {
    const store = await reopen();
    await openCycle(store, "pg-other");
    await expect(
      admin((db) =>
        db.transaction(async (tx) => {
          await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
          await tx.execute(sql`DELETE FROM budget.ledger_audit`);
        }),
      ),
    ).rejects.toMatchObject({
      // Drizzle wraps the driver error: PostgreSQL's SQLSTATE and message are on the cause.
      cause: { code: "42501", message: "permission denied for table ledger_audit" },
    });
    const visible = await admin((db) =>
      db.transaction(async (tx) => {
        await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
        await tx.execute(sql`SELECT set_config('app.user_id', 'pg-other', true)`);
        return (await tx.execute<{ user_id: string }>(sql`SELECT user_id FROM budget.ledger`)).rows;
      }),
    );
    expect(visible).toEqual([{ user_id: "pg-other" }]);
  });

  it("round-trips the record, the deferred week closes and the owed resolutions", async () => {
    const first = await reopen();
    const record = (await first.find("pg-other"))!;
    expect((await (await reopen()).find("pg-other"))!).toEqual(record);
    const deferred = {
      event: { id: "pg-week-1", userId: "pg-other", type: "week.closed" } as EventEnvelope,
      endsAt: NOW.toISOString(),
    };
    await first.deferWeekClose(deferred);
    await first.deferWeekClose({ ...deferred, endsAt: "2030-01-01T00:00:00.000Z" });
    const second = await reopen();
    expect(await second.listDeferredWeekCloses()).toContainEqual(deferred);
    await second.removeDeferredWeekClose("pg-week-1");
    expect(await second.listDeferredWeekCloses()).not.toContainEqual(deferred);
    await expect(second.listOwedResolutions()).resolves.toEqual(expect.any(Array));
  });
});
