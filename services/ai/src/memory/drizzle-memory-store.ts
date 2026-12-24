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
  const vectorText = (vector: readonly number[]) => JSON.stringify(vector);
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
    async embedded(userId, model) {
      const result = await asUser(userId, (tx) =>
        tx.execute<{ memory_id: string }>(
          sql`SELECT memory_id FROM ai.memory_embedding
              WHERE user_id = ${userId} AND model = ${model}`,
        ),
      );
      return new Set(result.rows.map((r) => r.memory_id));
    },
    async saveEmbeddings(userId, model, vectors) {
      if (vectors.length === 0) return;
      const values = sql.join(
        vectors.map(
          (v) => sql`(${v.memoryId}, ${userId}, ${model}, ${vectorText(v.vector)}::vector)`,
        ),
        sql`, `,
      );
      await asUser(userId, (tx) =>
        tx.execute(
          sql`INSERT INTO ai.memory_embedding (memory_id, user_id, model, embedding)
              VALUES ${values} ON CONFLICT (memory_id, model) DO NOTHING`,
        ),
      );
    },
    // An exact scan of one user's rows with pgvector's cosine distance: far too few for an index.
    async nearest(userId, model, vector) {
      const result = await asUser(userId, (tx) =>
        tx.execute<{ memory_id: string }>(
          sql`SELECT e.memory_id FROM ai.memory_embedding e
              JOIN ai.memory m ON m.id = e.memory_id
              WHERE e.user_id = ${userId} AND e.model = ${model}
              ORDER BY e.embedding <=> ${vectorText(vector)}::vector, m.created_at DESC`,
        ),
      );
      return result.rows.map((r) => r.memory_id);
    },
  };
}
