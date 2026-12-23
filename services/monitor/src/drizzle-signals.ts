/** PostgreSQL storage of the fault signals that still wait for their end. */
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { text, timestamp } from "drizzle-orm/pg-core";
import type { TicketSignal } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import { migrate } from "./migrate";
import type { SignalBackend } from "./signals";

const time = (name: string) => timestamp(name, { withTimezone: true });

const openSignal = serviceSchema("monitor").table("open_signal", {
  signalRef: text("signal_ref").primaryKey(),
  userId: text("user_id").notNull(),
  sessionId: text("session_id").notNull(),
  signal: text("signal").$type<TicketSignal>().notNull(),
  occurredAt: time("occurred_at").notNull(),
  blockEndsAt: time("block_ends_at"),
  endedAt: time("ended_at"),
});

const date = (iso: string | undefined) => (iso === undefined ? null : new Date(iso));

export function createDrizzleSignalBackend(db: NodePgDatabase): SignalBackend {
  return {
    async load() {
      await migrate(db);
      const rows = await db.select().from(openSignal);
      return rows.map(({ occurredAt, blockEndsAt, endedAt, ...r }) => ({
        ...r,
        occurredAt: occurredAt.toISOString(),
        ...(blockEndsAt ? { blockEndsAt: blockEndsAt.toISOString() } : {}),
        ...(endedAt ? { endedAt: endedAt.toISOString() } : {}),
      }));
    },
    async save(s) {
      const row = {
        ...s,
        occurredAt: new Date(s.occurredAt),
        blockEndsAt: date(s.blockEndsAt),
        endedAt: date(s.endedAt),
      };
      await db
        .insert(openSignal)
        .values(row)
        .onConflictDoUpdate({ target: openSignal.signalRef, set: row });
    },
    async delete(signalRef) {
      await db.delete(openSignal).where(eq(openSignal.signalRef, signalRef));
    },
  };
}
