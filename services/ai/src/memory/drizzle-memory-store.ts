/**
 * PostgreSQL store of `ai.memory`. Every statement runs as the non-bypassing `ai_app` role scoped
 * to one user (spec 40 section 5), like the key store.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { MemoryRecord, MemorySource, MemoryStore } from "./memory-store";

const memory = serviceSchema("ai").table("memory", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  fact: text("fact").notNull(),
  source: text("source").$type<MemorySource>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleMemoryStore(db: NodePgDatabase): MemoryStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE ai_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
  const mine = (userId: string, id: string) => and(eq(memory.userId, userId), eq(memory.id, id));

  return {
    async add(input) {
      const row: MemoryRecord = { ...input, id: input.id ?? randomUUID() };
      await asUser(row.userId, (tx) => tx.insert(memory).values(row));
      return row;
    },
    list: (userId) =>
      asUser(userId, (tx) =>
        tx.select().from(memory).where(eq(memory.userId, userId)).orderBy(desc(memory.createdAt)),
      ),
    async update(userId, id, changes) {
      const rows = await asUser(userId, (tx) =>
        tx.update(memory).set(changes).where(mine(userId, id)).returning(),
      );
      return rows[0] ?? null;
    },
    async remove(userId, id) {
      const rows = await asUser(userId, (tx) =>
        tx.delete(memory).where(mine(userId, id)).returning({ id: memory.id }),
      );
      return rows.length > 0;
    },
  };
}
