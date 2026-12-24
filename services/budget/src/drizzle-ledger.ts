/**
 * PostgreSQL repository of the budget ledger. One row per user holds the record; the audit trail
 * is kept in its own append-only table. Every statement runs as the non-bypassing `budget_app`
 * role scoped to one user (spec 40 section 5); only the retry jobs read across users. Amounts are
 * integer VND inside the JSON. Nothing from the record is logged.
 */
import { asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, jsonb, primaryKey, text } from "drizzle-orm/pg-core";
import { createDb, serviceSchema } from "@my-wife/service-kit";
import { createDrizzleBalanceStore } from "./drizzle-balances";
import { createDrizzleSpecialPeriodStore } from "./drizzle-special-periods";
import { createPersistentBudgetStore, type LedgerRepository } from "./ledger-store";
import { migrate } from "./migrate";
import type { AuditRecord, SampleBudgetRecord } from "./onboarding";
import type { DeferredWeekClose } from "./overspend";

const schema = serviceSchema("budget");

type StoredRecord = Omit<SampleBudgetRecord, "audit">;

const ledger = schema.table("ledger", {
  userId: text("user_id").primaryKey(),
  record: jsonb("record").$type<StoredRecord>().notNull(),
});

const ledgerAudit = schema.table(
  "ledger_audit",
  {
    userId: text("user_id").notNull(),
    seq: integer("seq").notNull(),
    entry: jsonb("entry").$type<AuditRecord>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.seq] })],
);

const deferredClose = schema.table("deferred_week_close", {
  eventId: text("event_id").primaryKey(),
  userId: text("user_id").notNull(),
  close: jsonb("close").$type<DeferredWeekClose>().notNull(),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

const split = ({ audit, ...record }: SampleBudgetRecord) => ({ audit, record });

export function createDrizzleLedgerRepository(db: NodePgDatabase): LedgerRepository {
  const scoped = <T>(setting: string, value: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
      await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
      return fn(tx);
    });
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    scoped("app.user_id", userId, fn);
  const asJob = <T>(fn: (tx: Tx) => Promise<T>) => scoped("app.job", "retry", fn);

  const auditOf = async (tx: Tx, userId: string) => {
    const rows = await tx
      .select()
      .from(ledgerAudit)
      .where(eq(ledgerAudit.userId, userId))
      .orderBy(asc(ledgerAudit.seq));
    return rows.map((r) => r.entry);
  };
  const append = async (tx: Tx, userId: string, entries: AuditRecord[], from: number) => {
    if (entries.length === 0) return;
    await tx
      .insert(ledgerAudit)
      .values(entries.map((entry, i) => ({ userId, seq: from + i, entry })));
  };
  const load = async (tx: Tx, userId: string, lock: boolean) => {
    const query = tx.select().from(ledger).where(eq(ledger.userId, userId));
    const [row] = await (lock ? query.for("update") : query);
    return row ? { ...row.record, audit: await auditOf(tx, userId) } : undefined;
  };

  return {
    read: (userId) =>
      // One snapshot, so the record and its audit entries always agree.
      db.transaction(
        async (tx) => {
          await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
          await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
          return load(tx, userId, false);
        },
        { isolationLevel: "repeatable read" },
      ),
    readAll: () =>
      asJob(async (tx) => {
        const rows = await tx.select().from(ledger);
        // The retries look at the ledger only; they never write it from this copy.
        return rows.map((r) => ({ ...r.record, audit: [] }));
      }),
    insert: (full) =>
      asUser(full.userId, async (tx) => {
        const { audit, record } = split(full);
        const inserted = await tx
          .insert(ledger)
          .values({ userId: full.userId, record })
          .onConflictDoNothing()
          .returning({ userId: ledger.userId });
        if (inserted.length === 0) return false;
        await append(tx, full.userId, audit, 0);
        return true;
      }),
    update: (userId, change) =>
      asUser(userId, async (tx) => {
        const full = await load(tx, userId, true);
        if (!full) return change(undefined);
        const before = JSON.stringify(split(full).record);
        const kept = full.audit.length;
        const result = await change(full);
        const { audit, record } = split(full);
        if (JSON.stringify(record) !== before) {
          await tx.update(ledger).set({ record }).where(eq(ledger.userId, userId));
        }
        await append(tx, userId, audit.slice(kept), kept);
        return result;
      }),
    deferWeekClose: (close) =>
      asUser(close.event.userId, async (tx) => {
        await tx
          .insert(deferredClose)
          .values({ eventId: close.event.id, userId: close.event.userId, close })
          .onConflictDoNothing();
      }),
    listDeferredWeekCloses: () =>
      asJob(async (tx) => (await tx.select().from(deferredClose)).map((r) => r.close)),
    removeDeferredWeekClose: (eventId) =>
      asJob(async (tx) => {
        await tx.delete(deferredClose).where(eq(deferredClose.eventId, eventId));
      }),
  };
}

/** Applies the migrations and returns the stores `main.ts` runs on. */
export async function openBudgetStore(databaseUrl: string) {
  const handle = createDb(databaseUrl);
  try {
    await migrate(handle.db);
  } catch (err) {
    await handle.close();
    throw err;
  }
  return {
    store: createPersistentBudgetStore(createDrizzleLedgerRepository(handle.db)),
    balances: createDrizzleBalanceStore(handle.db),
    specialPeriods: createDrizzleSpecialPeriodStore(handle.db),
    close: handle.close,
  };
}
