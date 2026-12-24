/**
 * PostgreSQL store of `ai.audit_log`, append-only. Tool arguments carry user content, so they are
 * sealed with the master key; without one the entry is stored without them.
 */
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigserial, text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import { asAiApp } from "../db";
import { decryptSecret, encryptSecret, type Keyring } from "../keys/secrets-crypto";
import type { AuditLog, ToolAuditEntry, ToolOutcome } from "./audit-log";

const auditLog = serviceSchema("ai").table("audit_log", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }),
  userId: text("user_id").notNull(),
  tool: text("tool").notNull(),
  outcome: text("outcome").$type<ToolOutcome>().notNull(),
  secretKeyId: text("secret_key_id"),
  sealedArgs: text("sealed_args"),
  at: timestamp("at", { withTimezone: true }).notNull(),
});

const binding = (userId: string, id: string) => `${userId}:audit_log:${id}`;

export function createDrizzleAuditLog(db: NodePgDatabase, ring: Keyring | null): AuditLog {
  /** The entry stays readable when its arguments can no longer be opened. */
  const open = (row: typeof auditLog.$inferSelect): ToolAuditEntry => {
    const entry = {
      id: row.id,
      userId: row.userId,
      tool: row.tool,
      outcome: row.outcome,
      at: row.at,
    };
    if (!ring || !row.secretKeyId || !row.sealedArgs) return entry;
    try {
      const sealed = { keyId: row.secretKeyId, payload: row.sealedArgs };
      const args: unknown = JSON.parse(decryptSecret(sealed, ring, binding(row.userId, row.id)));
      return { ...entry, args };
    } catch {
      return entry;
    }
  };

  return {
    async append(entry) {
      const id = randomUUID();
      const sealed =
        ring && entry.args !== undefined
          ? encryptSecret(JSON.stringify(entry.args), ring, binding(entry.userId, id))
          : null;
      await asAiApp(db, "app.user_id", entry.userId, (tx) =>
        tx.insert(auditLog).values({
          id,
          userId: entry.userId,
          tool: entry.tool,
          outcome: entry.outcome,
          secretKeyId: sealed?.keyId ?? null,
          sealedArgs: sealed?.payload ?? null,
          at: entry.at,
        }),
      );
      return { ...entry, id };
    },
    async list(userId) {
      const rows = await asAiApp(db, "app.user_id", userId, (tx) =>
        tx.select().from(auditLog).where(eq(auditLog.userId, userId)).orderBy(asc(auditLog.seq)),
      );
      return rows.map(open);
    },
  };
}
