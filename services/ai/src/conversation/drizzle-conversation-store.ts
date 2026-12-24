/**
 * PostgreSQL store of `ai.conversation_turn`. The text is untrusted user content: it is sealed
 * with the master key before it is written and is never logged.
 */
import { randomUUID } from "node:crypto";
import type { MoodTag } from "@my-wife/contracts";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigserial, text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import { asAiApp, type Tx } from "../db";
import { decryptSecret, encryptSecret, type Keyring } from "../keys/secrets-crypto";
import type { ConversationStore, ConversationTurn } from "./conversation-store";

const turns = serviceSchema("ai").table("conversation_turn", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }),
  userId: text("user_id").notNull(),
  role: text("role").$type<ConversationTurn["role"]>().notNull(),
  mood: text("mood").$type<MoodTag>(),
  secretKeyId: text("secret_key_id").notNull(),
  sealed: text("sealed").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

const binding = (userId: string, id: string) => `${userId}:conversation_turn:${id}`;

export function createDrizzleConversationStore(
  db: NodePgDatabase,
  ring: Keyring,
): ConversationStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    asAiApp(db, "app.user_id", userId, fn);

  /** A row sealed with a key that is no longer configured is left out, not a reason to fail. */
  const open = (row: typeof turns.$inferSelect): ConversationTurn[] => {
    try {
      const sealed = { keyId: row.secretKeyId, payload: row.sealed };
      return [
        {
          id: row.id,
          userId: row.userId,
          role: row.role,
          ...(row.mood ? { mood: row.mood } : {}),
          text: decryptSecret(sealed, ring, binding(row.userId, row.id)),
          at: row.createdAt,
        },
      ];
    } catch {
      return [];
    }
  };

  return {
    async append(input) {
      const id = randomUUID();
      const sealed = encryptSecret(input.text, ring, binding(input.userId, id));
      await asUser(input.userId, (tx) =>
        tx.insert(turns).values({
          id,
          userId: input.userId,
          role: input.role,
          mood: input.mood ?? null,
          secretKeyId: sealed.keyId,
          sealed: sealed.payload,
          createdAt: input.at,
        }),
      );
      return { ...input, id };
    },
    async listActive(userId, limit) {
      const rows = await asUser(userId, (tx) => {
        const newestFirst = tx
          .select()
          .from(turns)
          .where(eq(turns.userId, userId))
          .orderBy(desc(turns.seq));
        return limit === undefined ? newestFirst : newestFirst.limit(limit);
      });
      return rows.reverse().flatMap(open);
    },
    async usersWithTurns() {
      const rows = await asAiApp(db, "app.summary_sweep", "on", (tx) =>
        tx.selectDistinct({ userId: turns.userId }).from(turns),
      );
      return rows.map((r) => r.userId);
    },
    async compact(userId, turnIds) {
      if (turnIds.length === 0) return;
      await asUser(userId, (tx) =>
        tx.delete(turns).where(and(eq(turns.userId, userId), inArray(turns.id, [...turnIds]))),
      );
    },
  };
}
