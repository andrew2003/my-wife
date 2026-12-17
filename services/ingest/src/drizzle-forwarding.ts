/**
 * PostgreSQL store of forwarding addresses and pending Gmail confirmations. Every statement
 * runs as the non-bypassing `ingest_app` role scoped to one user (spec 40 section 5); the one
 * lookup without a user, from an address token, may read only the row of that token.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { text, timestamp } from "drizzle-orm/pg-core";
import { createDb, serviceSchema } from "@my-wife/service-kit";
import type { ForwardingStore } from "./forwarding";
import type { ForwardingAddressStore } from "./forwarding-address";
import { migrate } from "./migrate";

const schema = serviceSchema("ingest");

const address = schema.table("forwarding_address", {
  userId: text("user_id").primaryKey(),
  token: text("token").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

const confirmation = schema.table("forwarding_confirmation", {
  userId: text("user_id").primaryKey(),
  code: text("code").notNull(),
  link: text("link"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

function scoped(db: NodePgDatabase) {
  return <T>(setting: string, value: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE ingest_app"));
      await tx.execute(sql`SELECT set_config(${setting}, ${value}, true)`);
      return fn(tx);
    });
}

export function createDrizzleForwardingStores(db: NodePgDatabase): {
  addresses: ForwardingAddressStore;
  forwarding: ForwardingStore;
} {
  const within = scoped(db);
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    within("app.user_id", userId, fn);

  return {
    addresses: {
      claimToken: (userId, candidate, now) =>
        asUser(userId, async (tx) => {
          await tx
            .insert(address)
            .values({ userId, token: candidate, createdAt: now })
            .onConflictDoNothing({ target: address.userId });
          const [row] = await tx.select().from(address).where(eq(address.userId, userId));
          return row!.token;
        }),
      findUserByToken: (token) =>
        within("app.address_token", token, async (tx) => {
          const [row] = await tx.select().from(address).where(eq(address.token, token));
          return row?.userId ?? null;
        }),
    },
    forwarding: {
      async savePending(userId, pending) {
        const values = {
          userId,
          code: pending.code,
          link: pending.link,
          expiresAt: new Date(pending.expiresAt),
        };
        await asUser(userId, (tx) =>
          tx
            .insert(confirmation)
            .values(values)
            .onConflictDoUpdate({ target: confirmation.userId, set: values }),
        );
      },
      async findPending(userId, now) {
        const [row] = await asUser(userId, (tx) =>
          tx
            .select()
            .from(confirmation)
            .where(and(eq(confirmation.userId, userId), gte(confirmation.expiresAt, now))),
        );
        return row
          ? { code: row.code, link: row.link, expiresAt: row.expiresAt.toISOString() }
          : null;
      },
    },
  };
}

/** The persistent stores of a deployed `ingest` service; applies the migrations first. */
export async function openForwardingStores(databaseUrl: string) {
  const database = createDb(databaseUrl);
  await migrate(database.db);
  return { ...createDrizzleForwardingStores(database.db), close: database.close };
}
