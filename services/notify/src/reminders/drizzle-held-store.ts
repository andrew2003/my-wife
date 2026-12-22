/**
 * PostgreSQL store of `notify.held_message`, so messages waiting for a digest survive a restart.
 * Every statement runs as the non-bypassing `notify_app` role.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { jsonb, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { OutboundMessage } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import type { HeldStore } from "./held-store";

const heldTable = serviceSchema("notify").table(
  "held_message",
  {
    userId: text("user_id").notNull(),
    messageId: text("message_id").notNull(),
    message: jsonb("message").$type<OutboundMessage>().notNull(),
    since: timestamp("since", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.messageId] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleHeldStore(db: NodePgDatabase): HeldStore {
  const asRole = <T>(setting: string, value: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE notify_app"));
      await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
      return fn(tx);
    });
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    asRole("app.user_id", userId, fn);
  const these = (userId: string, ids: string[]) =>
    and(eq(heldTable.userId, userId), inArray(heldTable.messageId, ids));

  return {
    async add(userId, held) {
      await asUser(userId, (tx) =>
        tx
          .insert(heldTable)
          .values({
            userId,
            messageId: held.message.id,
            message: held.message,
            since: new Date(held.since),
          })
          .onConflictDoNothing(),
      );
    },
    async list(userId) {
      const rows = await asUser(userId, (tx) =>
        tx.select().from(heldTable).where(eq(heldTable.userId, userId)),
      );
      return rows.map((r) => ({ message: r.message, since: r.since.toISOString() }));
    },
    async userIds() {
      const rows = await asRole("app.job", "sweep", (tx) =>
        tx.selectDistinct({ userId: heldTable.userId }).from(heldTable),
      );
      return rows.map((r) => r.userId);
    },
    async defer(userId, ids, since) {
      await asUser(userId, (tx) =>
        tx
          .update(heldTable)
          .set({ since: new Date(since) })
          .where(these(userId, ids)),
      );
    },
    async remove(userId, ids) {
      await asUser(userId, (tx) => tx.delete(heldTable).where(these(userId, ids)));
    },
  };
}
