/**
 * PostgreSQL rows of the routines, in the `schedule` schema (SQL in `drizzle/`). Every statement
 * runs as the non-bypassing `schedule_app` role scoped to one user (spec 40 section 5).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigserial, jsonb, primaryKey, text } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { RoutineDef } from "./routine-defs";
import {
  createPersistentRoutineStores,
  type RoutineBackend,
  type RoutineWrite,
} from "./routine-persistence";
import type { LevelChange } from "./routines";

const schedule = serviceSchema("schedule");

const routineDef = schedule.table(
  "routine_def",
  {
    userId: text("user_id").notNull(),
    id: text("id").notNull(),
    /** Creation order; an update keeps it. */
    seq: bigserial("seq", { mode: "number" }),
    data: jsonb("data").$type<RoutineDef>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);
const levelChange = schedule.table(
  "routine_level_change",
  {
    userId: text("user_id").notNull(),
    routineId: text("routine_id").notNull(),
    data: jsonb("data").$type<LevelChange>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.routineId] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleRoutineBackend(db: NodePgDatabase): RoutineBackend {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE schedule_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
  return {
    load: (userId) =>
      asUser(userId, async (tx) => {
        const defs = await tx
          .select()
          .from(routineDef)
          .where(eq(routineDef.userId, userId))
          .orderBy(asc(routineDef.seq));
        const changes = await tx.select().from(levelChange).where(eq(levelChange.userId, userId));
        return { defs: defs.map((r) => r.data), changes: changes.map((r) => r.data) };
      }),
    save: (userId, writes) =>
      asUser(userId, async (tx) => {
        for (const write of writes) await apply(tx, userId, write);
      }),
  };
}

async function apply(tx: Tx, userId: string, write: RoutineWrite): Promise<void> {
  switch (write.type) {
    case "saveDef":
      await tx
        .insert(routineDef)
        .values({ userId, id: write.def.id, data: write.def })
        .onConflictDoUpdate({
          target: [routineDef.userId, routineDef.id],
          set: { data: write.def },
        });
      return;
    case "deleteDef":
      await tx
        .delete(routineDef)
        .where(and(eq(routineDef.userId, userId), eq(routineDef.id, write.id)));
      return;
    case "saveChange":
      await tx
        .insert(levelChange)
        .values({ userId, routineId: write.change.routineId, data: write.change })
        .onConflictDoUpdate({
          target: [levelChange.userId, levelChange.routineId],
          set: { data: write.change },
        });
      return;
    case "deleteChange":
      await tx
        .delete(levelChange)
        .where(and(eq(levelChange.userId, userId), eq(levelChange.routineId, write.routineId)));
  }
}

export const createDrizzleRoutineStores = (db: NodePgDatabase) =>
  createPersistentRoutineStores(createDrizzleRoutineBackend(db));
