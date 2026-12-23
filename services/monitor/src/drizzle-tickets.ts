/** PostgreSQL storage of the reason tickets and their urgent messages. */
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, jsonb, text } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import { migrate } from "./migrate";
import type { StoredTicket, TicketBackend } from "./ticket-store";

const reasonTicket = serviceSchema("monitor").table("reason_ticket", {
  signalRef: text("signal_ref").primaryKey(),
  userId: text("user_id").notNull(),
  rev: integer("rev").notNull(),
  ticket: jsonb("ticket").$type<StoredTicket["ticket"]>().notNull(),
  urgent: jsonb("urgent").$type<StoredTicket["urgent"]>(),
});

export function createDrizzleTicketBackend(db: NodePgDatabase): TicketBackend {
  return {
    async load() {
      await migrate(db);
      const rows = await db.select().from(reasonTicket);
      return rows.map(({ signalRef, rev, ticket, urgent }) => ({
        signalRef,
        rev,
        ticket,
        ...(urgent ? { urgent } : {}),
      }));
    },
    async save(r) {
      const row = { ...r, userId: r.ticket.userId, urgent: r.urgent ?? null };
      await db
        .insert(reasonTicket)
        .values(row)
        .onConflictDoUpdate({ target: reasonTicket.signalRef, set: row });
    },
    async delete(signalRef) {
      await db.delete(reasonTicket).where(eq(reasonTicket.signalRef, signalRef));
    },
  };
}
