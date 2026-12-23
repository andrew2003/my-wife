/** PostgreSQL storage of the session starts and ends that must survive a restart. */
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import { migrate } from "./migrate";
import type { StartBackend } from "./session-starts";

const time = (name: string) => timestamp(name, { withTimezone: true });

const sessionStart = serviceSchema("monitor").table("session_start", {
  sessionId: text("session_id").primaryKey(),
  userId: text("user_id").notNull(),
  startedAt: time("started_at"),
  endedAt: time("ended_at"),
});

const date = (iso: string | undefined) => (iso === undefined ? null : new Date(iso));

export function createDrizzleStartBackend(db: NodePgDatabase): StartBackend {
  return {
    async load() {
      await migrate(db);
      const rows = await db.select().from(sessionStart);
      return rows.map(({ startedAt, endedAt, ...r }) => ({
        ...r,
        ...(startedAt ? { startedAt: startedAt.toISOString() } : {}),
        ...(endedAt ? { endedAt: endedAt.toISOString() } : {}),
      }));
    },
    async save(s) {
      const row = { ...s, startedAt: date(s.startedAt), endedAt: date(s.endedAt) };
      await db
        .insert(sessionStart)
        .values(row)
        .onConflictDoUpdate({ target: sessionStart.sessionId, set: row });
    },
    async delete(sessionId) {
      await db.delete(sessionStart).where(eq(sessionStart.sessionId, sessionId));
    },
  };
}
