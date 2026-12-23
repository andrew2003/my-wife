/**
 * PostgreSQL rows of check-ins, sent reminders and habit days, in `schedule.routine_fact`. Every
 * statement runs as the non-bypassing `schedule_app` role scoped to one user (spec 40 section 5).
 */
import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { jsonb, primaryKey, text } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import { createDrizzleRoutineStores } from "./drizzle-routines";
import { createPersistentFactStores, type FactBackend, type FactKind } from "./fact-persistence";

const routineFact = serviceSchema("schedule").table(
  "routine_fact",
  {
    userId: text("user_id").notNull(),
    kind: text("kind").$type<FactKind>().notNull(),
    key: text("key").notNull(),
    data: jsonb("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind, t.key] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleFactBackend(db: NodePgDatabase): FactBackend {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE schedule_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
  return {
    load: (userId) =>
      asUser(userId, async (tx) => {
        const rows = await tx.select().from(routineFact).where(eq(routineFact.userId, userId));
        return rows.map(({ kind, key, data }) => ({ kind, key, data }));
      }),
    save: (userId, facts) =>
      asUser(userId, async (tx) => {
        for (const fact of facts) {
          await tx
            .insert(routineFact)
            .values({ userId, ...fact })
            .onConflictDoUpdate({
              target: [routineFact.userId, routineFact.kind, routineFact.key],
              set: { data: fact.data },
            });
        }
      }),
  };
}

/** Every durable routine store of the service, as `createApp` takes them. */
export function createDrizzleScheduleStores(db: NodePgDatabase) {
  const routines = createDrizzleRoutineStores(db);
  const { routineFacts, ...facts } = createPersistentFactStores(createDrizzleFactBackend(db));
  return { ...routines, ...facts, routineStore: { ...routines.routineStore, ...routineFacts } };
}
