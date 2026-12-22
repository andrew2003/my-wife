/**
 * PostgreSQL rows of the timetable and the days off, in the `schedule` schema (SQL in
 * `drizzle/`). Every statement runs as the non-bypassing `schedule_app` role scoped to one user
 * (spec 40 section 5).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { bigserial, jsonb, primaryKey, text } from "drizzle-orm/pg-core";
import { serviceSchema } from "@my-wife/service-kit";
import {
  createPersistentTimetableRows,
  type TimetableBackend,
  type TimetableState,
  type TimetableWrite,
} from "./timetable-persistence";

const schedule = serviceSchema("schedule");

const rowColumns = <T>() => ({
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  /** Insertion order; an update keeps it. */
  seq: bigserial("seq", { mode: "number" }),
  data: jsonb("data").$type<T>().notNull(),
});
const liveRow = schedule.table(
  "timetable_row",
  rowColumns<TimetableState["rows"][number]>(),
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);
const removedRow = schedule.table(
  "timetable_removed_row",
  rowColumns<TimetableState["removed"][number]>(),
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);
const dayOff = schedule.table(
  "timetable_day_off",
  { userId: text("user_id").notNull(), date: text("date").notNull() },
  (t) => [primaryKey({ columns: [t.userId, t.date] })],
);

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

export function createDrizzleTimetableBackend(db: NodePgDatabase): TimetableBackend {
  const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE schedule_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`);
      return fn(tx);
    });
  return {
    load: (userId) =>
      asUser(userId, async (tx) => {
        const live = await tx
          .select()
          .from(liveRow)
          .where(eq(liveRow.userId, userId))
          .orderBy(asc(liveRow.seq));
        const removed = await tx
          .select()
          .from(removedRow)
          .where(eq(removedRow.userId, userId))
          .orderBy(asc(removedRow.seq));
        const off = await tx.select().from(dayOff).where(eq(dayOff.userId, userId));
        return {
          rows: live.map((r) => r.data),
          removed: removed.map((r) => r.data),
          daysOff: off.map((r) => r.date),
        };
      }),
    save: (userId, writes) =>
      asUser(userId, async (tx) => {
        for (const write of writes) await apply(tx, userId, write);
      }),
  };
}

async function apply(tx: Tx, userId: string, write: TimetableWrite): Promise<void> {
  switch (write.type) {
    case "saveRow":
      await tx
        .insert(liveRow)
        .values({ userId, id: write.entry.row.id, data: write.entry })
        .onConflictDoUpdate({
          target: [liveRow.userId, liveRow.id],
          set: { data: write.entry },
        });
      return;
    case "deleteRow":
      await tx.delete(liveRow).where(and(eq(liveRow.userId, userId), eq(liveRow.id, write.id)));
      return;
    case "saveRemoved":
      await tx.insert(removedRow).values({ userId, id: write.entry.row.id, data: write.entry });
      return;
    case "addDayOff":
      await tx.insert(dayOff).values({ userId, date: write.date }).onConflictDoNothing();
      return;
    case "removeDayOff":
      await tx.delete(dayOff).where(and(eq(dayOff.userId, userId), eq(dayOff.date, write.date)));
  }
}

export const createDrizzleTimetableRows = (db: NodePgDatabase) =>
  createPersistentTimetableRows(createDrizzleTimetableBackend(db));
