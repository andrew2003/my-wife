/**
 * PostgreSQL rows of the routines, in the `schedule` schema (SQL in `drizzle/`). Every statement
 * runs as the non-bypassing `schedule_app` role scoped to one user (spec 40 section 5).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigserial, jsonb, primaryKey, text } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import type { RoutineDef } from "./routine-defs";
import { createPersistentRoutineStores, type RoutineBackend } from "./routine-persistence";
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
    async saveDef(def) {
      await asUser(def.userId, (tx) =>
        tx
          .insert(routineDef)
          .values({ userId: def.userId, id: def.id, data: def })
          .onConflictDoUpdate({
            target: [routineDef.userId, routineDef.id],
            set: { data: def },
          }),
      );
    },
    async deleteDef(userId, id) {
      await asUser(userId, (tx) =>
        tx.delete(routineDef).where(and(eq(routineDef.userId, userId), eq(routineDef.id, id))),
      );
    },
    async saveChange(change) {
      await asUser(change.userId, (tx) =>
        tx
          .insert(levelChange)
          .values({ userId: change.userId, routineId: change.routineId, data: change })
          .onConflictDoUpdate({
            target: [levelChange.userId, levelChange.routineId],
            set: { data: change },
          }),
      );
    },
    async deleteChange(userId, routineId) {
      await asUser(userId, (tx) =>
        tx
          .delete(levelChange)
          .where(and(eq(levelChange.userId, userId), eq(levelChange.routineId, routineId))),
      );
    },
  };
}

export const createDrizzleRoutineStores = (db: NodePgDatabase) =>
  createPersistentRoutineStores(createDrizzleRoutineBackend(db));
