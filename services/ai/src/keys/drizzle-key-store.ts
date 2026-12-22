/**
 * PostgreSQL store of `ai.llm_key`. Every statement runs as the non-bypassing `ai_app` role
 * scoped to one user (spec 40 section 5). Only sealed secrets pass through here.
 */
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { boolean, jsonb, text, timestamp } from "drizzle-orm/pg-core";
import type { LlmKeyTestResult, ModelRole } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import type { LlmKeyStore, StoredLlmKey } from "./key-store";
import type { LlmProvider } from "./key-validator";

const llmKey = serviceSchema("ai").table("llm_key", {
  userId: text("user_id").notNull(),
  keyId: text("key_id").notNull(),
  role: text("role").$type<ModelRole>().notNull(),
  provider: text("provider").$type<LlmProvider>().notNull(),
  model: text("model").notNull(),
  valid: boolean("valid").notNull(),
  secretKeyId: text("secret_key_id").notNull(),
  sealed: text("sealed").notNull(),
  lastFour: text("last_four"),
  lastTestAt: timestamp("last_test_at", { withTimezone: true }),
  lastTestResult: text("last_test_result").$type<LlmKeyTestResult>(),
  models: jsonb("models").$type<string[]>().notNull(),
  modelsFetchedAt: timestamp("models_fetched_at", { withTimezone: true }),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

const fromRow = (row: typeof llmKey.$inferSelect): StoredLlmKey => ({
  userId: row.userId,
  keyId: row.keyId,
  role: row.role,
  provider: row.provider,
  model: row.model,
  valid: row.valid,
  sealed: { keyId: row.secretKeyId, payload: row.sealed },
  lastFour: row.lastFour,
  lastTest:
    row.lastTestAt && row.lastTestResult
      ? { at: row.lastTestAt, result: row.lastTestResult }
      : null,
  models: row.models,
  modelsFetchedAt: row.modelsFetchedAt,
});

export function createDrizzleLlmKeyStore(db: NodePgDatabase): LlmKeyStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE ai_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });

  return {
    async put({ sealed, lastFour, lastTest, models, modelsFetchedAt, ...key }) {
      // Every column is set, so a replaced key never inherits the facts of the old one.
      const values = {
        ...key,
        secretKeyId: sealed.keyId,
        sealed: sealed.payload,
        lastFour: lastFour ?? null,
        lastTestAt: lastTest?.at ?? null,
        lastTestResult: lastTest?.result ?? null,
        models: models ?? [],
        modelsFetchedAt: modelsFetchedAt ?? null,
      };
      await asUser(key.userId, (tx) =>
        tx
          .insert(llmKey)
          .values(values)
          .onConflictDoUpdate({ target: [llmKey.userId, llmKey.role], set: values }),
      );
    },
    async list(userId) {
      const rows = await asUser(userId, (tx) =>
        tx.select().from(llmKey).where(eq(llmKey.userId, userId)).orderBy(asc(llmKey.keyId)),
      );
      return rows.map(fromRow);
    },
    async listPage(userId, limit, after) {
      // One row beyond the page tells whether another page follows.
      const rows = await asUser(userId, (tx) =>
        tx
          .select()
          .from(llmKey)
          .where(
            and(eq(llmKey.userId, userId), after === null ? undefined : gt(llmKey.keyId, after)),
          )
          .orderBy(asc(llmKey.keyId))
          .limit(limit + 1),
      );
      const items = rows.slice(0, limit).map(fromRow);
      return { items, next: rows.length > limit ? (items.at(-1)?.keyId ?? null) : null };
    },
    async getByRole(userId, role) {
      const [row] = await asUser(userId, (tx) =>
        tx
          .select()
          .from(llmKey)
          .where(and(eq(llmKey.userId, userId), eq(llmKey.role, role))),
      );
      return row ? fromRow(row) : null;
    },
    async delete(userId, keyId) {
      const removed = await asUser(userId, (tx) =>
        tx
          .delete(llmKey)
          .where(and(eq(llmKey.userId, userId), eq(llmKey.keyId, keyId)))
          .returning({ keyId: llmKey.keyId }),
      );
      return removed.length > 0;
    },
    async recordTest(userId, keyId, { lastTest, ...patch }) {
      await asUser(userId, (tx) =>
        tx
          .update(llmKey)
          .set({ ...patch, lastTestAt: lastTest?.at, lastTestResult: lastTest?.result })
          .where(and(eq(llmKey.userId, userId), eq(llmKey.keyId, keyId))),
      );
    },
  };
}
