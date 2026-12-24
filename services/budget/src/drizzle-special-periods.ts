/**
 * PostgreSQL store of the special-mode periods. Every statement runs as the non-bypassing
 * `budget_app` role scoped to one user (spec 40 section 5).
 */
import { asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { SpecialPeriodStore } from "./special-periods";

const table = serviceSchema("budget").table(
  "special_period",
  {
    userId: text("user_id").notNull(),
    id: text("id").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleSpecialPeriodStore(db: NodePgDatabase): SpecialPeriodStore {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
  return {
    save: (userId, period) =>
      asUser(userId, async (tx) => {
        await tx
          .insert(table)
          .values({
            userId,
            id: period.id,
            startsAt: new Date(period.from),
            endsAt: new Date(period.to),
          })
          .onConflictDoNothing();
      }),
    list: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx
          .select()
          .from(table)
          .where(eq(table.userId, userId))
          .orderBy(asc(table.startsAt), asc(table.id));
        return rows.map((r) => ({
          id: r.id,
          from: r.startsAt.toISOString(),
          to: r.endsAt.toISOString(),
        }));
      }),
  };
}
