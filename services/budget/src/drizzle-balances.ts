/**
 * PostgreSQL repository of the weekly balance check: the submitted balances (append-only) and,
 * per checked period, the open gap and what was last reported. Every statement runs as the
 * non-bypassing `budget_app` role scoped to one user (spec 40 section 5). Amounts are integer VND.
 */
import { and, asc, desc, eq, isNotNull, lte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigint, integer, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { BalancePeriod, BalanceSnapshot, BalanceSnapshotStore } from "./balance-check";

const schema = serviceSchema("budget");

const snapshotTable = schema.table(
  "balance_snapshot",
  {
    userId: text("user_id").notNull(),
    bankAccountId: text("bank_account_id").notNull(),
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull(),
    takenAtText: text("taken_at_text").notNull(),
    balanceVnd: bigint("balance_vnd", { mode: "number" }).notNull(),
    source: text("source").$type<BalanceSnapshot["source"]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.bankAccountId, t.takenAt] })],
);

const periodTable = schema.table(
  "balance_period",
  {
    userId: text("user_id").notNull(),
    id: text("id").notNull(),
    bankAccountId: text("bank_account_id").notNull(),
    takenAtText: text("taken_at_text").notNull(),
    gapVnd: bigint("gap_vnd", { mode: "number" }),
    bookingRef: text("booking_ref"),
    revision: integer("revision"),
    openDiffVnd: bigint("open_diff_vnd", { mode: "number" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

const toSnapshot = (r: typeof snapshotTable.$inferSelect): BalanceSnapshot => ({
  bankAccountId: r.bankAccountId,
  balanceVnd: r.balanceVnd,
  source: r.source,
  takenAt: r.takenAtText,
});

const toPeriod = (r: typeof periodTable.$inferSelect): BalancePeriod => ({
  id: r.id,
  bankAccountId: r.bankAccountId,
  takenAt: r.takenAtText,
  gapVnd: r.gapVnd,
  bookingRef: r.bookingRef,
  report: r.revision === null ? null : { revision: r.revision, openDiffVnd: r.openDiffVnd },
});

const upsertPeriod = async (tx: Tx, userId: string, period: BalancePeriod) => {
  const values = {
    bankAccountId: period.bankAccountId,
    takenAtText: period.takenAt,
    gapVnd: period.gapVnd,
    bookingRef: period.bookingRef,
    revision: period.report?.revision ?? null,
    openDiffVnd: period.report?.openDiffVnd ?? null,
  };
  await tx
    .insert(periodTable)
    .values({ userId, id: period.id, ...values })
    .onConflictDoUpdate({ target: [periodTable.userId, periodTable.id], set: values });
};

export function createDrizzleBalanceStore(db: NodePgDatabase): BalanceSnapshotStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
  const newest = (userId: string, bankAccountId: string, count: number) =>
    asUser(userId, async (tx) => {
      const rows = await tx
        .select()
        .from(snapshotTable)
        .where(
          and(eq(snapshotTable.userId, userId), eq(snapshotTable.bankAccountId, bankAccountId)),
        )
        .orderBy(desc(snapshotTable.takenAt))
        .limit(count);
      return rows.map(toSnapshot);
    });

  return {
    latest: async (userId, bankAccountId) => (await newest(userId, bankAccountId, 1))[0],
    lastPeriod: async (userId, bankAccountId) => {
      const [actual, previous] = await newest(userId, bankAccountId, 2);
      return previous && actual ? { previous, actual } : undefined;
    },
    // One transaction: a stored balance never loses the gap it showed.
    add: (userId, snapshot, period) =>
      asUser(userId, async (tx) => {
        await tx.insert(snapshotTable).values({
          userId,
          bankAccountId: snapshot.bankAccountId,
          takenAt: new Date(snapshot.takenAt),
          takenAtText: snapshot.takenAt,
          balanceVnd: snapshot.balanceVnd,
          source: snapshot.source,
        });
        if (period) await upsertPeriod(tx, userId, period);
      }),
    periodAt: (userId, bankAccountId, takenAt) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(snapshotTable)
          .where(
            and(
              eq(snapshotTable.userId, userId),
              eq(snapshotTable.bankAccountId, bankAccountId),
              lte(snapshotTable.takenAt, new Date(takenAt)),
            ),
          )
          .orderBy(desc(snapshotTable.takenAt))
          .limit(2);
        const [actual, previous] = rows.map(toSnapshot);
        if (!previous || !actual || Date.parse(actual.takenAt) !== Date.parse(takenAt)) return;
        return { previous, actual };
      }),
    periods: (userId, bankAccountId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(periodTable)
          .where(and(eq(periodTable.userId, userId), eq(periodTable.bankAccountId, bankAccountId)));
        return rows.map(toPeriod);
      }),
    period: (userId, id) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(periodTable)
          .where(and(eq(periodTable.userId, userId), eq(periodTable.id, id)));
        return row ? toPeriod(row) : undefined;
      }),
    save: (userId, period) => asUser(userId, (tx) => upsertPeriod(tx, userId, period)),
    openGaps: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(periodTable)
          .where(and(eq(periodTable.userId, userId), isNotNull(periodTable.gapVnd)))
          .orderBy(asc(sql`${periodTable.takenAtText}::timestamptz`), asc(periodTable.id));
        return rows.map(toPeriod);
      }),
  };
}
