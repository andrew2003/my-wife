/**
 * PostgreSQL stores of the `rules` records. A change of money and its audit record are written
 * in one transaction, and unique constraints keep a redelivered event from being booked twice.
 */
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigint, boolean, customType, integer, jsonb, text, timestamp } from "drizzle-orm/pg-core";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { createDb, serviceSchema } from "@my-wife/service-kit";
import {
  newestOf,
  type CommitmentContract,
  type ContractStore,
  type SignedTerms,
} from "./contract";
import type { CycleContractStore } from "./cycle-contract";
import { createDrizzleFaultStore } from "./drizzle-faults";
import { createScope, type Tx } from "./drizzle-scope";
import type { EvidenceRecord, EvidenceStore } from "./evidence";
import type { FaultStore } from "./fault";
import { migrate } from "./migrate";
import {
  reinstated,
  withoutRetraction,
  type OverspendRemoval,
  type PenaltyAuditRecord,
  type PenaltyLedgerEntry,
  type PenaltyStore,
} from "./penalty";
import type { PenaltyDebtRecord, PenaltyDebtStore } from "./penalty-source";
import type { RewardStore, RewardWeekRecord } from "./reward";
import type { SuspendedEntry, TrialRecord, TrialStore } from "./trial";
import type { WeeklyPenaltyRecord, WeeklyPenaltyStore } from "./weekly-fault-penalty";

const schema = serviceSchema("rules");

const identitySeq = () => bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity();
const at = (name: string) => timestamp(name, { withTimezone: true });
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

const penalty = schema.table("penalty", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  seq: identitySeq(),
  sourceKey: text("source_key").notNull(),
  paymentRef: text("payment_ref"),
  entry: jsonb("entry").$type<PenaltyLedgerEntry>().notNull(),
  eventPublishedAt: at("event_published_at"),
  paidEventPublishedAt: at("paid_event_published_at"),
});

const overspendRemoval = schema.table("overspend_removal", {
  userId: text("user_id").notNull(),
  sourceKey: text("source_key").notNull(),
  record: jsonb("record").$type<OverspendRemoval>().notNull(),
});

const penaltyAudit = schema.table("penalty_audit", {
  userId: text("user_id").notNull(),
  seq: identitySeq(),
  penaltyId: text("penalty_id").notNull(),
  record: jsonb("record").$type<PenaltyAuditRecord>().notNull(),
});

const penaltyDebt = schema.table("penalty_debt", {
  userId: text("user_id").notNull(),
  seq: identitySeq(),
  penaltyId: text("penalty_id").notNull(),
  raiseKey: bigint("raise_key", { mode: "number" }).notNull(),
  record: jsonb("record").$type<PenaltyDebtRecord>().notNull(),
});

const trial = schema.table("trial", {
  userId: text("user_id").notNull(),
  record: jsonb("record").$type<TrialRecord>().notNull(),
});

const trialEntry = schema.table("trial_entry", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  seq: identitySeq(),
  status: text("status").$type<"suspended" | "due">().notNull(),
  entry: jsonb("entry").$type<SuspendedEntry>().notNull(),
});

const contract = schema.table("contract", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  cycleId: text("cycle_id").notNull(),
  version: integer("version").notNull(),
  contract: jsonb("contract").$type<CommitmentContract>().notNull(),
  terms: jsonb("terms").$type<SignedTerms>(),
  eventPublishedAt: at("event_published_at"),
});

const openedCycle = schema.table("opened_cycle", {
  userId: text("user_id").notNull(),
  firstDay: text("first_day").notNull(),
  cycleId: text("cycle_id").notNull(),
});

const closedCycle = schema.table("closed_cycle", {
  userId: text("user_id").notNull(),
  cycleId: text("cycle_id").notNull(),
});

const weekTable = <R>(name: string) =>
  schema.table(name, {
    userId: text("user_id").notNull(),
    weekId: text("week_id").notNull(),
    firstDay: text("first_day").notNull(),
    /** A second settlement of a first day, stored before the constraint; never written now. */
    repeatedWeek: boolean("repeated_week").notNull().default(false),
    record: jsonb("record").$type<R>().notNull(),
  });
const weeklyPenalty = weekTable<WeeklyPenaltyRecord>("weekly_penalty");
const rewardWeek = weekTable<RewardWeekRecord>("reward_week");

const deferredWeek = schema.table("deferred_week", {
  userId: text("user_id").notNull(),
  kind: text("kind").$type<"penalty" | "reward">().notNull(),
  weekId: text("week_id").notNull(),
  firstDay: text("first_day").notNull(),
  event: jsonb("event").$type<EventEnvelope>().notNull(),
});

const evidence = schema.table("evidence", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  faultId: text("fault_id").notNull(),
  record: jsonb("record").$type<Omit<EvidenceRecord, "sealed">>().notNull(),
  sealed: bytea("sealed").notNull(),
});

type Scope = ReturnType<typeof createScope>;

/**
 * Owed events being sent by this process; a restart forgets them, so they are sent again.
 * `owed` is read again after the claim, so a publish that just finished is not repeated.
 */
function createClaims() {
  const claims = new Set<string>();
  const keyOf = (userId: string, id: string) => JSON.stringify([userId, id]);
  return {
    async claim<T extends { id: string }>(
      userId: string,
      owed: () => Promise<T | undefined>,
    ): Promise<T | undefined> {
      const seen = await owed();
      if (!seen) return undefined;
      const key = keyOf(userId, seen.id);
      if (claims.has(key)) return undefined;
      claims.add(key);
      const fresh = await owed();
      if (!fresh) claims.delete(key);
      return fresh;
    },
    release(userId: string, id: string) {
      claims.delete(keyOf(userId, id));
    },
  };
}

function penaltyStore({ asUser }: Scope): PenaltyStore {
  const issued = createClaims();
  const paid = createClaims();
  const byId = (userId: string, id: string) => and(eq(penalty.userId, userId), eq(penalty.id, id));
  const bySource = (userId: string, sourceKey: string) =>
    and(eq(penalty.userId, userId), eq(penalty.sourceKey, sourceKey));
  const addAudit = (tx: Tx, userId: string, record: PenaltyAuditRecord) =>
    tx.insert(penaltyAudit).values({ userId, penaltyId: record.penaltyId, record });
  const locked = async (tx: Tx, userId: string, id: string) => {
    const [row] = await tx.select().from(penalty).where(byId(userId, id)).for("update");
    return row;
  };
  /** Writes the changed entry and its audit record. */
  const change = async (
    tx: Tx,
    userId: string,
    entry: PenaltyLedgerEntry,
    audit: PenaltyAuditRecord,
    columns: { paymentRef?: string; eventPublishedAt?: null } = {},
  ) => {
    const next = { ...entry, auditRefs: [...entry.auditRefs, audit.id] };
    await tx
      .update(penalty)
      .set({ ...columns, entry: next })
      .where(byId(userId, entry.id));
    await addAudit(tx, userId, audit);
    return next;
  };

  const removalOf = (userId: string, sourceKey: string) =>
    and(eq(overspendRemoval.userId, userId), eq(overspendRemoval.sourceKey, sourceKey));

  return {
    async noteRemoval(userId, removal) {
      await asUser(userId, async (tx) => {
        const rows = await tx
          .insert(overspendRemoval)
          .values({ userId, sourceKey: removal.sourceKey, record: removal })
          .onConflictDoNothing()
          .returning({ sourceKey: overspendRemoval.sourceKey });
        if (rows.length > 0) return;
        const where = removalOf(userId, removal.sourceKey);
        const [row] = await tx.select().from(overspendRemoval).where(where).for("update");
        const known = row && Date.parse(row.record.sourceOccurredAt);
        if (known !== undefined && known < Date.parse(removal.sourceOccurredAt)) {
          await tx.update(overspendRemoval).set({ record: removal }).where(where);
        }
      });
    },
    findRemoval: (userId, sourceKey) =>
      asUser(userId, async (tx) => {
        const [row] = await tx.select().from(overspendRemoval).where(removalOf(userId, sourceKey));
        return row?.record;
      }),
    insertOnce: (userId, entry, audit) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .insert(penalty)
          .values({ userId, id: entry.id, sourceKey: entry.sourceKey, entry })
          .onConflictDoNothing({ target: [penalty.userId, penalty.sourceKey] })
          .returning({ id: penalty.id });
        if (rows.length === 0) return false;
        await addAudit(tx, userId, audit);
        return true;
      }),
    findBySource: (userId, sourceKey) =>
      asUser(userId, async (tx) => {
        const [row] = await tx.select().from(penalty).where(bySource(userId, sourceKey));
        return row?.entry;
      }),
    claimOwedEvent: (userId, sourceKey) =>
      issued.claim(userId, () =>
        asUser(userId, async (tx) => {
          const [row] = await tx.select().from(penalty).where(bySource(userId, sourceKey));
          return row && row.eventPublishedAt === null ? row.entry : undefined;
        }),
      ),
    releaseEventClaim: (userId, id) => issued.release(userId, id),
    async markEventPublished(userId, id, publishedAt) {
      await asUser(userId, (tx) =>
        tx
          .update(penalty)
          .set({ eventPublishedAt: new Date(publishedAt) })
          .where(byId(userId, id)),
      );
      issued.release(userId, id);
    },
    markPaid: (userId, id, payment, audit) =>
      asUser(userId, async (tx) => {
        const row = await locked(tx, userId, id);
        if (!row || row.entry.status !== "due") return undefined;
        const [used] = await tx
          .select({ id: penalty.id })
          .from(penalty)
          .where(
            and(eq(penalty.userId, userId), eq(penalty.paymentRef, payment.bankTransactionRef)),
          );
        if (used) return undefined;
        return change(
          tx,
          userId,
          {
            ...withoutRetraction(row.entry),
            amountVnd: payment.amountVnd ?? row.entry.amountVnd,
            status: "paid",
            paymentTransactionId: payment.transactionId,
          },
          audit,
          { paymentRef: payment.bankTransactionRef },
        );
      }),
    async markDue(userId, id, dueDate, audit) {
      const moved = await asUser(userId, async (tx) => {
        const row = await locked(tx, userId, id);
        if (!row || row.entry.status !== "suspended") return undefined;
        // The suspended notice was published; the payment request is a new owed event.
        return change(tx, userId, { ...row.entry, status: "due", dueDate }, audit, {
          eventPublishedAt: null,
        });
      });
      if (moved) issued.release(userId, id);
      return moved;
    },
    raiseAmount: (userId, id, raise, audit) =>
      asUser(userId, async (tx) => {
        const row = await locked(tx, userId, id);
        if (!row || row.entry.status === "paid" || raise.amountVnd <= row.entry.amountVnd) {
          return undefined;
        }
        const raises =
          row.entry.status === "due"
            ? [...(row.entry.raises ?? []), { at: audit.at, fromVnd: row.entry.amountVnd }]
            : row.entry.raises;
        return change(
          tx,
          userId,
          {
            ...row.entry,
            amountVnd: raise.amountVnd,
            dueDate: raise.dueDate,
            ...(raises ? { raises } : {}),
          },
          audit,
        );
      }),
    lowerAmount: (userId, id, amountVnd, audit) =>
      asUser(userId, async (tx) => {
        const row = await locked(tx, userId, id);
        if (!row || row.entry.status === "paid" || amountVnd >= row.entry.amountVnd) {
          return undefined;
        }
        return change(tx, userId, { ...row.entry, amountVnd }, audit);
      }),
    retract: (userId, id, audit) =>
      asUser(userId, async (tx) => {
        const row = await locked(tx, userId, id);
        if (!row || row.entry.status === "paid" || row.entry.retractedAt) return undefined;
        return change(tx, userId, { ...row.entry, retractedAt: audit.at }, audit);
      }),
    reinstate: (userId, id, owed, audit) =>
      asUser(userId, async (tx) => {
        const row = await locked(tx, userId, id);
        if (!row?.entry.retractedAt) return undefined;
        const next = reinstated(row.entry, owed, audit);
        await tx.update(penalty).set({ entry: next }).where(byId(userId, id));
        await addAudit(tx, userId, audit);
        return next;
      }),
    async addAudit(userId, audit) {
      await asUser(userId, async (tx) => {
        const row = await locked(tx, userId, audit.penaltyId);
        if (row) await change(tx, userId, row.entry, audit);
      });
    },
    claimPaidEvent: (userId, id) =>
      paid.claim(userId, () =>
        asUser(userId, async (tx) => {
          const [row] = await tx.select().from(penalty).where(byId(userId, id));
          return row && row.entry.status === "paid" && row.paidEventPublishedAt === null
            ? row.entry
            : undefined;
        }),
      ),
    releasePaidEventClaim: (userId, id) => paid.release(userId, id),
    async markPaidEventPublished(userId, id, publishedAt) {
      await asUser(userId, (tx) =>
        tx
          .update(penalty)
          .set({ paidEventPublishedAt: new Date(publishedAt) })
          .where(byId(userId, id)),
      );
      paid.release(userId, id);
    },
    list: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(penalty)
          .where(eq(penalty.userId, userId))
          .orderBy(asc(penalty.seq));
        return rows.map((r) => r.entry);
      }),
    audit: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(penaltyAudit)
          .where(eq(penaltyAudit.userId, userId))
          .orderBy(asc(penaltyAudit.seq));
        return rows.map((r) => r.record);
      }),
  };
}

function penaltyDebtStore({ asUser }: Scope): PenaltyDebtStore {
  const list = (userId: string) =>
    asUser(userId, async (tx) => {
      const rows = await tx
        .select()
        .from(penaltyDebt)
        .where(eq(penaltyDebt.userId, userId))
        .orderBy(asc(penaltyDebt.seq));
      return rows.map((r) => r.record);
    });
  return {
    insertOnce: (userId, record) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .insert(penaltyDebt)
          .values({
            userId,
            penaltyId: record.penaltyId,
            raiseKey: record.raisedToVnd ?? 0,
            record,
          })
          .onConflictDoNothing()
          .returning({ penaltyId: penaltyDebt.penaltyId });
        return rows.length > 0;
      }),
    find: async (userId, penaltyId) => (await list(userId)).find((r) => r.penaltyId === penaltyId),
    list,
    balance: (userId) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(penaltyDebt)
          .where(eq(penaltyDebt.userId, userId))
          .orderBy(desc(penaltyDebt.seq))
          .limit(1);
        return row?.record.shortfallVnd ?? 0;
      }),
  };
}

function trialStore({ asUser, asJob }: Scope): TrialStore {
  const suspendedOf = (userId: string) =>
    and(eq(trialEntry.userId, userId), eq(trialEntry.status, "suspended"));
  const entryOf = (userId: string, id: string) =>
    and(eq(trialEntry.userId, userId), eq(trialEntry.id, id));
  return {
    find: (userId) =>
      asUser(userId, async (tx) => {
        const [row] = await tx.select().from(trial).where(eq(trial.userId, userId));
        return row?.record;
      }),
    create: (record) =>
      asUser(record.userId, async (tx) => {
        const rows = await tx
          .insert(trial)
          .values({ userId: record.userId, record })
          .onConflictDoNothing()
          .returning({ userId: trial.userId });
        return rows.length > 0;
      }),
    async update(userId, patch) {
      await asUser(userId, async (tx) => {
        const [row] = await tx.select().from(trial).where(eq(trial.userId, userId)).for("update");
        if (!row) return;
        await tx
          .update(trial)
          .set({ record: { ...row.record, ...patch } })
          .where(eq(trial.userId, userId));
      });
    },
    open: () =>
      asJob("rules", async (tx) => {
        const waiting = new Set(
          (
            await tx
              .selectDistinct({ userId: trialEntry.userId })
              .from(trialEntry)
              .where(eq(trialEntry.status, "suspended"))
          ).map((r) => r.userId),
        );
        return (await tx.select().from(trial))
          .map((r) => r.record)
          .filter((t) => !(t.state === "settled" && t.settledPublished && !waiting.has(t.userId)));
      }),
    suspended: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(trialEntry)
          .where(suspendedOf(userId))
          .orderBy(asc(trialEntry.seq));
        return rows.map((r) => r.entry);
      }),
    async markDue(userId, lines) {
      await asUser(userId, async (tx) => {
        for (const line of lines) {
          await tx.update(trialEntry).set({ status: "due" }).where(entryOf(userId, line.entryId));
        }
      });
    },
    async addSuspended(userId, entries) {
      if (entries.length === 0) return;
      await asUser(userId, (tx) =>
        tx
          .insert(trialEntry)
          .values(
            entries.map((e) => ({ userId, id: e.id, status: "suspended" as const, entry: e })),
          )
          .onConflictDoNothing(),
      );
    },
    async setSuspendedAmount(userId, entryId, amountVnd) {
      await asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(trialEntry)
          .where(and(entryOf(userId, entryId), eq(trialEntry.status, "suspended")))
          .for("update");
        if (!row) return;
        await tx
          .update(trialEntry)
          .set({ entry: { ...row.entry, amountVnd } })
          .where(entryOf(userId, entryId));
      });
    },
  };
}

function contractStore({ asUser }: Scope): ContractStore {
  const claims = createClaims();
  const latest = (userId: string, cycleId: string) =>
    asUser(userId, async (tx) => {
      const [row] = await tx
        .select()
        .from(contract)
        .where(and(eq(contract.userId, userId), eq(contract.cycleId, cycleId)))
        .orderBy(desc(contract.version))
        .limit(1);
      return row;
    });
  const allSigned = (userId: string) =>
    asUser(userId, async (tx) => {
      const rows = await tx.select().from(contract).where(eq(contract.userId, userId));
      return rows.map((r) => r.contract);
    });
  return {
    findSigned: async (userId, cycleId) => (await latest(userId, cycleId))?.contract,
    newestSigned: async (userId) => newestOf(await allSigned(userId)),
    allSigned,
    findTerms: async (userId, cycleId) => (await latest(userId, cycleId))?.terms ?? undefined,
    latestVersion: async (userId, cycleId) => (await latest(userId, cycleId))?.version ?? 0,
    claimOwedEvent: (userId, cycleId) =>
      claims.claim(userId, async () => {
        const row = await latest(userId, cycleId);
        return row && row.eventPublishedAt === null ? row.contract : undefined;
      }),
    releaseEventClaim: (userId, id) => claims.release(userId, id),
    save: (userId, signed, terms) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .insert(contract)
          .values({
            userId,
            id: signed.id,
            cycleId: signed.cycleId,
            version: signed.version,
            contract: signed,
            terms,
          })
          .onConflictDoNothing()
          .returning({ id: contract.id });
        return rows.length > 0;
      }),
    async markEventPublished(userId, id, publishedAt) {
      await asUser(userId, (tx) =>
        tx
          .update(contract)
          .set({ eventPublishedAt: new Date(publishedAt) })
          .where(and(eq(contract.userId, userId), eq(contract.id, id))),
      );
      claims.release(userId, id);
    },
  };
}

function cycleContractStore({ asUser }: Scope): CycleContractStore {
  const history = (userId: string) =>
    asUser(userId, async (tx) => {
      const rows = await tx
        .select()
        .from(openedCycle)
        .where(eq(openedCycle.userId, userId))
        .orderBy(asc(openedCycle.firstDay));
      return rows.map((r) => ({ cycleId: r.cycleId, firstDay: r.firstDay }));
    });
  return {
    history,
    latest: async (userId) => (await history(userId)).at(-1),
    async save(userId, cycle) {
      await asUser(userId, (tx) =>
        tx
          .insert(openedCycle)
          .values({ userId, firstDay: cycle.firstDay, cycleId: cycle.cycleId })
          .onConflictDoNothing(),
      );
    },
    async markClosed(userId, cycleId) {
      await asUser(userId, (tx) =>
        tx.insert(closedCycle).values({ userId, cycleId }).onConflictDoNothing(),
      );
    },
    isClosed: (userId, cycleId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(closedCycle)
          .where(and(eq(closedCycle.userId, userId), eq(closedCycle.cycleId, cycleId)));
        return rows.length > 0;
      }),
  };
}

/** The week closes waiting for one of the two weekly computations. */
function deferredWeeks({ asUser, asJob }: Scope, kind: "penalty" | "reward") {
  const of = (userId: string, weekId: string) =>
    and(
      eq(deferredWeek.userId, userId),
      eq(deferredWeek.kind, kind),
      eq(deferredWeek.weekId, weekId),
    );
  return {
    async defer(event: EventEnvelope) {
      const { weekId, firstDay } = event.payload as EventPayload<"week.closed">;
      await asUser(event.userId, (tx) =>
        tx
          .insert(deferredWeek)
          .values({ userId: event.userId, kind, weekId, firstDay, event })
          .onConflictDoUpdate({
            target: [deferredWeek.userId, deferredWeek.kind, deferredWeek.weekId],
            set: { event },
          }),
      );
    },
    async undefer(userId: string, weekId: string) {
      await asUser(userId, (tx) => tx.delete(deferredWeek).where(of(userId, weekId)));
    },
    deferred: () =>
      asJob("rules", async (tx) => {
        const rows = await tx
          .select()
          .from(deferredWeek)
          .where(eq(deferredWeek.kind, kind))
          .orderBy(asc(deferredWeek.firstDay));
        return rows.map((r) => r.event);
      }),
  };
}

function weeklyPenaltyStore(scope: Scope): WeeklyPenaltyStore {
  const { asUser } = scope;
  const of = (userId: string, weekId: string) =>
    and(eq(weeklyPenalty.userId, userId), eq(weeklyPenalty.weekId, weekId));
  const find = (userId: string, weekId: string) =>
    asUser(userId, async (tx) => {
      const [row] = await tx.select().from(weeklyPenalty).where(of(userId, weekId));
      return row?.record;
    });
  return {
    ...deferredWeeks(scope, "penalty"),
    find,
    findByFirstDay: (userId, firstDay) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(weeklyPenalty)
          .where(
            and(
              eq(weeklyPenalty.userId, userId),
              eq(weeklyPenalty.firstDay, firstDay),
              eq(weeklyPenalty.repeatedWeek, false),
            ),
          );
        return row?.record;
      }),
    insertOnce: (userId, record) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .insert(weeklyPenalty)
          .values({ userId, weekId: record.weekId, firstDay: record.firstDay, record })
          .onConflictDoNothing()
          .returning({ weekId: weeklyPenalty.weekId });
        return rows.length > 0;
      }),
    async attachPenalty(userId, weekId, penaltyId) {
      await asUser(userId, (tx) =>
        tx
          .update(weeklyPenalty)
          .set({
            record: sql`jsonb_set(${weeklyPenalty.record}, '{penaltyId}', to_jsonb(${penaltyId}::text))`,
          })
          .where(of(userId, weekId)),
      );
    },
    carriedInto: (userId, firstDay) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(weeklyPenalty)
          .where(and(eq(weeklyPenalty.userId, userId), lt(weeklyPenalty.firstDay, firstDay)))
          .orderBy(desc(weeklyPenalty.firstDay), asc(weeklyPenalty.repeatedWeek))
          .limit(1);
        return row?.record.carryOutVnd ?? 0;
      }),
    list: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(weeklyPenalty)
          .where(eq(weeklyPenalty.userId, userId))
          .orderBy(asc(weeklyPenalty.firstDay), asc(weeklyPenalty.repeatedWeek));
        return rows.map((r) => r.record);
      }),
  };
}

function rewardStore(scope: Scope): RewardStore {
  const { asUser } = scope;
  const of = (userId: string, weekId: string) =>
    and(eq(rewardWeek.userId, userId), eq(rewardWeek.weekId, weekId));
  return {
    ...deferredWeeks(scope, "reward"),
    find: (userId, weekId) =>
      asUser(userId, async (tx) => {
        const [row] = await tx.select().from(rewardWeek).where(of(userId, weekId));
        return row?.record;
      }),
    list: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(rewardWeek)
          .where(eq(rewardWeek.userId, userId))
          .orderBy(asc(rewardWeek.firstDay), asc(rewardWeek.repeatedWeek));
        return rows.map((row) => row.record);
      }),
    previous: (userId, firstDay) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(rewardWeek)
          .where(and(eq(rewardWeek.userId, userId), lt(rewardWeek.firstDay, firstDay)))
          .orderBy(desc(rewardWeek.firstDay), asc(rewardWeek.repeatedWeek))
          .limit(1);
        return row?.record;
      }),
    findByFirstDay: (userId, firstDay) =>
      asUser(userId, async (tx) => {
        const [row] = await tx
          .select()
          .from(rewardWeek)
          .where(
            and(
              eq(rewardWeek.userId, userId),
              eq(rewardWeek.firstDay, firstDay),
              eq(rewardWeek.repeatedWeek, false),
            ),
          );
        return row?.record;
      }),
    insertOnce: (userId, record) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .insert(rewardWeek)
          .values({ userId, weekId: record.weekId, firstDay: record.firstDay, record })
          .onConflictDoNothing()
          .returning({ weekId: rewardWeek.weekId });
        return rows.length > 0;
      }),
    async markPublished(userId, weekId) {
      await asUser(userId, (tx) =>
        tx
          .update(rewardWeek)
          .set({ record: sql`jsonb_set(${rewardWeek.record}, '{published}', 'true'::jsonb)` })
          .where(of(userId, weekId)),
      );
    },
    async rewrite(userId, records) {
      // One transaction, so a streak is never left half counted.
      await asUser(userId, async (tx) => {
        for (const record of records) {
          await tx.update(rewardWeek).set({ record }).where(of(userId, record.weekId));
        }
      });
    },
  };
}

function evidenceStore({ asUser, asJob }: Scope): EvidenceStore {
  return {
    async put({ sealed, ...record }) {
      await asUser(record.userId, (tx) =>
        tx.insert(evidence).values({
          userId: record.userId,
          id: record.id,
          faultId: record.faultId,
          record,
          sealed,
        }),
      );
    },
    listByFault: (userId, faultId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(evidence)
          .where(and(eq(evidence.userId, userId), eq(evidence.faultId, faultId)));
        return rows.map((r) => ({ ...r.record, sealed: r.sealed }));
      }),
    factsByFault: (userId, faultId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select({ record: evidence.record })
          .from(evidence)
          .where(and(eq(evidence.userId, userId), eq(evidence.faultId, faultId)));
        return rows.map((r) => r.record);
      }),
    all: () =>
      asJob("rules", (tx) =>
        tx
          .select({ id: evidence.id, userId: evidence.userId, faultId: evidence.faultId })
          .from(evidence),
      ),
    async delete(userId, id) {
      await asUser(userId, (tx) =>
        tx.delete(evidence).where(and(eq(evidence.userId, userId), eq(evidence.id, id))),
      );
    },
  };
}

/** Everything `rules` keeps; the names match the dependencies of `createApp`. */
export type RulesStores = {
  faultStore: FaultStore;
  penaltyStore: PenaltyStore;
  penaltyDebtStore: PenaltyDebtStore;
  trialStore: TrialStore;
  contractStore: ContractStore;
  cycleContractStore: CycleContractStore;
  weeklyPenaltyStore: WeeklyPenaltyStore;
  rewardStore: RewardStore;
  evidenceStore: EvidenceStore;
};

export function createDrizzleStores(db: NodePgDatabase): RulesStores {
  const scope = createScope(db);
  return {
    faultStore: createDrizzleFaultStore(db),
    penaltyStore: penaltyStore(scope),
    penaltyDebtStore: penaltyDebtStore(scope),
    trialStore: trialStore(scope),
    contractStore: contractStore(scope),
    cycleContractStore: cycleContractStore(scope),
    weeklyPenaltyStore: weeklyPenaltyStore(scope),
    rewardStore: rewardStore(scope),
    evidenceStore: evidenceStore(scope),
  };
}

/** Brings the schema up to date and returns the stores with their connection pool. */
export async function openRulesStores(
  databaseUrl: string,
): Promise<{ stores: RulesStores; close: () => Promise<void> }> {
  const { db, close } = createDb(databaseUrl);
  try {
    await migrate(db);
  } catch (err) {
    await close();
    throw err;
  }
  return { stores: createDrizzleStores(db), close };
}
