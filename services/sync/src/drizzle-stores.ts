/**
 * PostgreSQL stores of the `sync` schema (SQL in `drizzle/`). Every statement runs as the
 * non-bypassing `sync_app` role scoped to one user (spec 40 section 5). Secrets are sealed
 * before they are written and are never logged.
 */
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { boolean, jsonb, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { CalendarProvider } from "@my-wife/contracts";
import { serviceSchema } from "@my-wife/service-kit";
import type { AppleCredentials, AppleCredentialStore } from "./apple/apple-calendar";
import type { LinkRecord, LinkStore, SyncTarget } from "./auth/google-auth";
import { decryptToken, encryptToken } from "./auth/token-crypto";
import type { ChosenProviderStore } from "./calendar/calendar-choice";
import type { CalendarState, CalendarStateStore } from "./calendar/calendar-state";
import type { EventMap } from "./calendar/calendar-sync";

const sync = serviceSchema("sync");

const link = sync.table(
  "link",
  {
    userId: text("user_id").notNull(),
    target: text("target").$type<SyncTarget>().notNull(),
    state: text("state").$type<LinkRecord["state"]>().notNull(),
    pendingState: text("pending_state"),
    refreshTokenEnc: text("refresh_token_enc"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    maskTitles: boolean("mask_titles").notNull(),
    calendarId: text("calendar_id"),
    accountEmailEnc: text("account_email_enc"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.target] })],
);
const appleCredential = sync.table("apple_credential", {
  userId: text("user_id").primaryKey(),
  sealed: text("sealed").notNull(),
});
const chosenProvider = sync.table(
  "chosen_provider",
  {
    userId: text("user_id").notNull(),
    provider: text("provider").$type<CalendarProvider>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] })],
);

const disconnectedProvider = sync.table(
  "disconnected_provider",
  {
    userId: text("user_id").notNull(),
    provider: text("provider").$type<CalendarProvider>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] })],
);

const eventMap = sync.table(
  "event_map",
  {
    userId: text("user_id").notNull(),
    provider: text("provider").$type<CalendarProvider>().notNull(),
    entityId: text("entity_id").notNull(),
    externalId: text("external_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider, t.entityId] })],
);
const calendarState = sync.table("calendar_state", {
  userId: text("user_id").primaryKey(),
  state: jsonb("state").$type<CalendarState>().notNull(),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

function scoped(db: NodePgDatabase) {
  return <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE sync_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
}

const toRecord = (row: typeof link.$inferSelect): LinkRecord => ({
  userId: row.userId,
  target: row.target,
  state: row.state,
  pendingState: row.pendingState,
  refreshTokenEnc: row.refreshTokenEnc,
  lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
  maskTitles: row.maskTitles,
  ...(row.calendarId ? { calendarId: row.calendarId } : {}),
  ...(row.accountEmailEnc ? { accountEmailEnc: row.accountEmailEnc } : {}),
});

export function createDrizzleLinkStore(db: NodePgDatabase): LinkStore {
  const asUser = scoped(db);
  return {
    async get(userId, target) {
      const [row] = await asUser(userId, (tx) =>
        tx
          .select()
          .from(link)
          .where(and(eq(link.userId, userId), eq(link.target, target))),
      );
      return row && toRecord(row);
    },
    async put(record) {
      const values = {
        userId: record.userId,
        target: record.target,
        state: record.state,
        pendingState: record.pendingState,
        refreshTokenEnc: record.refreshTokenEnc,
        lastSyncedAt: record.lastSyncedAt ? new Date(record.lastSyncedAt) : null,
        maskTitles: record.maskTitles,
        calendarId: record.calendarId ?? null,
        accountEmailEnc: record.accountEmailEnc ?? null,
      };
      await asUser(record.userId, (tx) =>
        tx
          .insert(link)
          .values(values)
          .onConflictDoUpdate({ target: [link.userId, link.target], set: values }),
      );
    },
    async list(userId) {
      const rows = await asUser(userId, (tx) =>
        tx.select().from(link).where(eq(link.userId, userId)),
      );
      return rows.map(toRecord);
    },
  };
}

export function createDrizzleAppleCredentialStore(
  db: NodePgDatabase,
  secret: string,
): AppleCredentialStore {
  const asUser = scoped(db);
  return {
    async save(userId, credentials: AppleCredentials) {
      const sealed = encryptToken(JSON.stringify(credentials), secret);
      await asUser(userId, (tx) =>
        tx
          .insert(appleCredential)
          .values({ userId, sealed })
          .onConflictDoUpdate({ target: appleCredential.userId, set: { sealed } }),
      );
    },
    async load(userId) {
      const [row] = await asUser(userId, (tx) =>
        tx.select().from(appleCredential).where(eq(appleCredential.userId, userId)),
      );
      return row ? (JSON.parse(decryptToken(row.sealed, secret)) as AppleCredentials) : null;
    },
    async delete(userId) {
      await asUser(userId, (tx) =>
        tx.delete(appleCredential).where(eq(appleCredential.userId, userId)),
      );
    },
  };
}

export function createDrizzleChosenProviders(db: NodePgDatabase): ChosenProviderStore {
  const asUser = scoped(db);
  return {
    async add(userId, provider) {
      await asUser(userId, async (tx) => {
        await tx
          .delete(disconnectedProvider)
          .where(
            and(
              eq(disconnectedProvider.userId, userId),
              eq(disconnectedProvider.provider, provider),
            ),
          );
        await tx.insert(chosenProvider).values({ userId, provider }).onConflictDoNothing();
      });
    },
    async disconnect(userId, provider) {
      await asUser(userId, async (tx) => {
        await tx
          .delete(chosenProvider)
          .where(and(eq(chosenProvider.userId, userId), eq(chosenProvider.provider, provider)));
        await tx.insert(disconnectedProvider).values({ userId, provider }).onConflictDoNothing();
      });
    },
    async disconnected(userId) {
      const rows = await asUser(userId, (tx) =>
        tx.select().from(disconnectedProvider).where(eq(disconnectedProvider.userId, userId)),
      );
      return rows.map((r) => r.provider);
    },
    async remove(userId, provider) {
      await asUser(userId, (tx) =>
        tx
          .delete(chosenProvider)
          .where(and(eq(chosenProvider.userId, userId), eq(chosenProvider.provider, provider))),
      );
    },
    async list(userId) {
      const rows = await asUser(userId, (tx) =>
        tx.select().from(chosenProvider).where(eq(chosenProvider.userId, userId)),
      );
      return rows.map((r) => r.provider);
    },
  };
}

/** The `entity id -> external id` mapping of one provider. */
export function createDrizzleEventMap(db: NodePgDatabase, provider: CalendarProvider): EventMap {
  const asUser = scoped(db);
  const all = (userId: string) => and(eq(eventMap.userId, userId), eq(eventMap.provider, provider));
  const one = (userId: string, entityId: string) =>
    and(all(userId), eq(eventMap.entityId, entityId));
  const columns = {
    entityId: eventMap.entityId,
    externalId: eventMap.externalId,
    fingerprint: eventMap.fingerprint,
  };
  return {
    async get(userId, entityId) {
      const [row] = await asUser(userId, (tx) =>
        tx.select(columns).from(eventMap).where(one(userId, entityId)),
      );
      return row;
    },
    async put(userId, entry) {
      await asUser(userId, (tx) =>
        tx
          .insert(eventMap)
          .values({ userId, provider, ...entry })
          .onConflictDoUpdate({
            target: [eventMap.userId, eventMap.provider, eventMap.entityId],
            set: { externalId: entry.externalId, fingerprint: entry.fingerprint },
          }),
      );
    },
    async delete(userId, entityId) {
      await asUser(userId, (tx) => tx.delete(eventMap).where(one(userId, entityId)));
    },
    async list(userId) {
      return asUser(userId, (tx) => tx.select(columns).from(eventMap).where(all(userId)));
    },
  };
}

export function createDrizzleCalendarStateStore(db: NodePgDatabase): CalendarStateStore {
  const asUser = scoped(db);
  return {
    async load(userId) {
      const [row] = await asUser(userId, (tx) =>
        tx.select().from(calendarState).where(eq(calendarState.userId, userId)),
      );
      return row?.state;
    },
    async save(userId, state) {
      await asUser(userId, (tx) =>
        tx
          .insert(calendarState)
          .values({ userId, state })
          .onConflictDoUpdate({ target: calendarState.userId, set: { state } }),
      );
    },
  };
}
