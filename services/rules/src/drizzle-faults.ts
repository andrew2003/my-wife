/**
 * PostgreSQL store of the fault ledger and the admin incidents. A change of a fault and its
 * audit record are written in one transaction.
 */
import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigint, boolean, jsonb, text, timestamp } from "drizzle-orm/pg-core";
import { createDb, serviceSchema } from "@my-wife/service-kit";
import {
  faultPageKey,
  type FaultAuditRecord,
  type FaultLedgerEntry,
  type FaultStore,
  type HeldReason,
  type IncidentWindow,
  type OwedFaultEvent,
  type SpecialPeriod,
} from "./fault";
import { createScope, type Tx } from "./drizzle-scope";
import { migrate } from "./migrate";

const schema = serviceSchema("rules");

const fault = schema.table("fault", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  signalRef: text("signal_ref").notNull(),
  type: text("type").notNull(),
  status: text("status").notNull(),
  honestReason: boolean("honest_reason").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  entry: jsonb("entry").$type<FaultLedgerEntry>().notNull(),
  eventType: text("event_type").$type<OwedFaultEvent["eventType"]>().notNull(),
  eventPublishedAt: timestamp("event_published_at", { withTimezone: true }),
});

const faultAudit = schema.table("fault_audit", {
  userId: text("user_id").notNull(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  faultId: text("fault_id").notNull(),
  record: jsonb("record").$type<FaultAuditRecord>().notNull(),
});

const heldReason = schema.table("held_reason", {
  userId: text("user_id").notNull(),
  signalRef: text("signal_ref").notNull(),
  reason: jsonb("reason").$type<HeldReason>().notNull(),
});

/** Incidents are declared by the admin for everyone or a list of users: no owner column. */
const incident = schema.table("incident", {
  id: text("id").notNull(),
  window: jsonb("incident_window").$type<IncidentWindow>().notNull(),
});

const specialPeriod = schema.table("special_period", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  period: jsonb("period").$type<SpecialPeriod>().notNull(),
});

export function createDrizzleFaultStore(db: NodePgDatabase): FaultStore {
  const { asUser, asJob } = createScope(db);

  const addAudit = (tx: Tx, userId: string, record: FaultAuditRecord) =>
    tx.insert(faultAudit).values({ userId, faultId: record.faultId, record });
  const byId = (userId: string, faultId: string) =>
    and(eq(fault.userId, userId), eq(fault.id, faultId));
  const bySignal = (userId: string, signalRef: string) =>
    and(eq(fault.userId, userId), eq(fault.signalRef, signalRef));

  /** Owed events being sent by this process; a restart forgets them, so they are sent again. */
  const claims = new Set<string>();
  const claimKey = (userId: string, faultId: string) => JSON.stringify([userId, faultId]);

  return {
    insertOnce: (userId, entry, audit) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .insert(fault)
          .values({
            userId,
            id: entry.id,
            signalRef: entry.signalRef,
            type: entry.type,
            status: entry.status,
            honestReason: entry.honestReason,
            occurredAt: new Date(entry.occurredAt),
            entry,
            eventType: entry.status === "final" ? "fault.final" : "fault.opened",
          })
          .onConflictDoNothing({ target: [fault.userId, fault.signalRef] })
          .returning({ id: fault.id });
        if (rows.length === 0) return false;
        await addAudit(tx, userId, audit);
        return true;
      }),

    findBySignal: (userId, signalRef) =>
      asUser(userId, async (tx) => {
        const [row] = await tx.select().from(fault).where(bySignal(userId, signalRef));
        return row?.entry;
      }),

    transition: (userId, faultId, from, to, audit, patch) =>
      asUser(userId, async (tx) => {
        const [row] = await tx.select().from(fault).where(byId(userId, faultId)).for("update");
        if (!row || !from.includes(row.entry.status)) return undefined;
        const entry: FaultLedgerEntry = { ...row.entry, ...patch, status: to };
        await tx
          .update(fault)
          .set({ entry, status: to, honestReason: entry.honestReason })
          .where(byId(userId, faultId));
        await addAudit(tx, userId, audit);
        return entry;
      }),

    listUserIds: () =>
      asJob("faults", async (tx) => {
        const rows = await tx.selectDistinct({ userId: fault.userId }).from(fault);
        return rows.map((r) => r.userId);
      }),

    countHonest: (userId, type, from, to) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select({ id: fault.id })
          .from(fault)
          .where(
            and(
              eq(fault.userId, userId),
              eq(fault.type, type),
              eq(fault.honestReason, true),
              gt(fault.occurredAt, from),
              lte(fault.occurredAt, to),
            ),
          );
        return rows.length;
      }),

    async claimOwedEvent(userId, signalRef) {
      const row = await asUser(userId, async (tx) => {
        const [found] = await tx.select().from(fault).where(bySignal(userId, signalRef));
        return found;
      });
      if (!row || row.eventPublishedAt !== null) return undefined;
      const key = claimKey(userId, row.id);
      if (claims.has(key)) return undefined;
      claims.add(key);
      return { entry: row.entry, eventType: row.eventType };
    },

    releaseEventClaim(userId, faultId) {
      claims.delete(claimKey(userId, faultId));
    },

    async markEventPublished(userId, faultId, at) {
      await asUser(userId, (tx) =>
        tx
          .update(fault)
          .set({ eventPublishedAt: new Date(at) })
          .where(byId(userId, faultId)),
      );
      claims.delete(claimKey(userId, faultId));
    },

    async holdReason(userId, reason) {
      await asUser(userId, (tx) =>
        tx
          .insert(heldReason)
          .values({ userId, signalRef: reason.signalRef, reason })
          .onConflictDoNothing(),
      );
    },

    heldReason: (userId, signalRef) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(heldReason)
          .where(and(eq(heldReason.userId, userId), eq(heldReason.signalRef, signalRef)));
        return row?.reason;
      }),

    list: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(fault)
          .where(eq(fault.userId, userId))
          .orderBy(asc(fault.seq));
        return rows.map((r) => r.entry);
      }),

    async listPage(userId, limit, after) {
      const [at = "", id = ""] = after?.split("|") ?? [];
      if (after !== null && Number.isNaN(Date.parse(at))) return { items: [], next: null };
      const rows = await asUser(userId, (tx) =>
        tx
          .select()
          .from(fault)
          .where(
            and(
              eq(fault.userId, userId),
              after === null
                ? undefined
                : sql`(${fault.occurredAt}, ${fault.id}) < (${at}::timestamptz, ${id})`,
            ),
          )
          .orderBy(desc(fault.occurredAt), desc(fault.id))
          .limit(limit + 1),
      );
      const items = rows.slice(0, limit).map((r) => r.entry);
      const last = items[items.length - 1];
      return { items, next: rows.length > limit && last ? faultPageKey(last) : null };
    },

    async saveIncident(window) {
      await asJob("rules", (tx) =>
        tx
          .insert(incident)
          .values({ id: window.id, window })
          .onConflictDoUpdate({ target: incident.id, set: { window } }),
      );
    },

    findIncident: (id) =>
      asJob("rules", async (tx) => {
        const [row] = await tx.select().from(incident).where(eq(incident.id, id));
        return row?.window;
      }),

    listIncidents: () =>
      asJob("rules", async (tx) => (await tx.select().from(incident)).map((r) => r.window)),

    async saveSpecialPeriod(userId, period) {
      await asUser(userId, (tx) =>
        tx.insert(specialPeriod).values({ userId, id: period.id, period }).onConflictDoNothing(),
      );
    },

    listSpecialPeriods: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx.select().from(specialPeriod).where(eq(specialPeriod.userId, userId));
        return rows.map((r) => r.period);
      }),

    audit: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(faultAudit)
          .where(eq(faultAudit.userId, userId))
          .orderBy(asc(faultAudit.seq));
        return rows.map((r) => r.record);
      }),
  };
}

/** Brings the schema up to date and returns the store with its connection pool. */
export async function openFaultStore(
  databaseUrl: string,
): Promise<{ store: FaultStore; close: () => Promise<void> }> {
  const { db, close } = createDb(databaseUrl);
  try {
    await migrate(db);
  } catch (err) {
    await close();
    throw err;
  }
  return { store: createDrizzleFaultStore(db), close };
}
