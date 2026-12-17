/**
 * PostgreSQL store of `notify.push_subscription`. Every statement runs as the non-bypassing
 * `notify_app` role scoped to one user (spec 40 section 5).
 */
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { PushStore, StoredPushSubscription } from "./push-service";

const pushSubscription = serviceSchema("notify").table("push_subscription", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  endpointIndex: text("endpoint_index").notNull(),
  sealed: text("sealed").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

const fromRow = (row: typeof pushSubscription.$inferSelect): StoredPushSubscription => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

export function createDrizzlePushStore(db: NodePgDatabase): PushStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });

  return {
    async findByEndpoint(userId, endpointIndex) {
      const [row] = await asUser(userId, (tx) =>
        tx
          .select()
          .from(pushSubscription)
          .where(
            and(
              eq(pushSubscription.userId, userId),
              eq(pushSubscription.endpointIndex, endpointIndex),
            ),
          ),
      );
      return row && fromRow(row);
    },
    async listByUser(userId) {
      const rows = await asUser(userId, (tx) =>
        tx.select().from(pushSubscription).where(eq(pushSubscription.userId, userId)),
      );
      return rows.map(fromRow);
    },
    async save(record) {
      const [row] = await asUser(record.userId, (tx) =>
        tx
          .insert(pushSubscription)
          .values({ ...record, createdAt: new Date(record.createdAt) })
          .onConflictDoUpdate({
            target: [pushSubscription.userId, pushSubscription.endpointIndex],
            set: { sealed: record.sealed },
          })
          .returning({ id: pushSubscription.id }),
      );
      return row!.id;
    },
    async remove(userId, id) {
      await asUser(userId, (tx) =>
        tx
          .delete(pushSubscription)
          .where(and(eq(pushSubscription.userId, userId), eq(pushSubscription.id, id))),
      );
    },
  };
}
