/** PostgreSQL storage of the pauses of monitoring. */
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, jsonb, text } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { BreakBackend, StoredBreak } from "./break-store";
import { migrate } from "./migrate";

const monitoringBreak = serviceSchema("monitor").table("monitoring_break", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  rev: integer("rev").notNull(),
  pause: jsonb("pause").$type<StoredBreak["pause"]>().notNull(),
});

export function createDrizzleBreakBackend(db: NodePgDatabase): BreakBackend {
  return {
    async load() {
      await migrate(db);
      const rows = await db.select().from(monitoringBreak);
      return rows.map(({ rev, pause }) => ({ rev, pause }));
    },
    async save({ rev, pause }) {
      const row = { id: pause.id, userId: pause.userId, rev, pause };
      await db
        .insert(monitoringBreak)
        .values(row)
        .onConflictDoUpdate({ target: monitoringBreak.id, set: row });
    },
    async delete(id) {
      await db.delete(monitoringBreak).where(eq(monitoringBreak.id, id));
    },
  };
}
