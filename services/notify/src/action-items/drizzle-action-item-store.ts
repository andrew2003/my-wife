/**
 * PostgreSQL store of `notify.action_item`: open items and the facts notify keeps about them
 * (messaged time, resolved time), so they survive a restart. Every statement runs as the
 * non-bypassing `notify_app` role with `app.user_id` set.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigserial, boolean, jsonb, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { ActionItem } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import type { ActionItemStore, StoredActionItem } from "./action-item-service";

const actionItemTable = serviceSchema("notify").table(
  "action_item",
  {
    userId: text("user_id").notNull(),
    itemKey: text("item_key").notNull(),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    item: jsonb("item").$type<ActionItem>().notNull(),
    messaged: boolean("messaged").notNull(),
    dueReminded: boolean("due_reminded").notNull(),
    messagedAt: timestamp("messaged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.itemKey] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleActionItemStore(db: NodePgDatabase): ActionItemStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });

  return {
    async list(userId) {
      const rows = await asUser(userId, (tx) =>
        tx
          .select()
          .from(actionItemTable)
          .where(eq(actionItemTable.userId, userId))
          .orderBy(asc(actionItemTable.seq)),
      );
      return rows.map((r): StoredActionItem => ({
        key: r.itemKey,
        item: r.item,
        messaged: r.messaged,
        dueReminded: r.dueReminded,
        messagedAt: r.messagedAt?.toISOString() ?? null,
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
      }));
    },
    async put(userId, record) {
      const values = {
        item: record.item,
        messaged: record.messaged,
        dueReminded: record.dueReminded,
        messagedAt: record.messagedAt === null ? null : new Date(record.messagedAt),
        resolvedAt: record.resolvedAt === null ? null : new Date(record.resolvedAt),
      };
      await asUser(userId, (tx) =>
        tx
          .insert(actionItemTable)
          .values({ userId, itemKey: record.key, ...values })
          .onConflictDoUpdate({
            target: [actionItemTable.userId, actionItemTable.itemKey],
            set: values,
          }),
      );
    },
    async userIds() {
      // The sweep policy (migration 0004) lets this one read run without a user.
      const rows = await db.transaction(async (tx) => {
        await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
        await tx.execute(sql`SELECT set_config('app.job', 'sweep', true)`);
        return tx.selectDistinct({ userId: actionItemTable.userId }).from(actionItemTable);
      });
      return rows.map((r) => r.userId);
    },
    async remove(userId, key) {
      await asUser(userId, (tx) =>
        tx
          .delete(actionItemTable)
          .where(and(eq(actionItemTable.userId, userId), eq(actionItemTable.itemKey, key))),
      );
    },
  };
}
