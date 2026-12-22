import { createUserQueue, failure, type RoutinePersistence } from "./routine-persistence";
import { createTimetableRows, type TimetableRows, type TimetableState } from "./timetable-rows";

export type { TimetableState };
type RowEntry = TimetableState["rows"][number];
type RemovedEntry = TimetableState["removed"][number];

export type TimetableWrite =
  | { type: "saveRow"; entry: RowEntry }
  | { type: "deleteRow"; id: string }
  | { type: "saveRemoved"; entry: RemovedEntry }
  | { type: "addDayOff"; date: string }
  | { type: "removeDayOff"; date: string };

/** Durable timetable rows and days off, one user at a time. */
export interface TimetableBackend {
  /** Rows in the order they were created, removed rows in the order they were removed. */
  load(userId: string): Promise<TimetableState>;
  /** Applies the writes in order, all or none. */
  save(userId: string, writes: readonly TimetableWrite[]): Promise<void>;
}

/** Loads a user before the synchronous rows are read, and saves what one request changed. */
export type TimetablePersistence = RoutinePersistence;

/** The writes that turn `before` into `after`. A removed row never changes or comes back. */
function diff(before: TimetableState, after: TimetableState): TimetableWrite[] {
  const writes: TimetableWrite[] = [];
  const old = new Map(before.rows.map((e) => [e.row.id, JSON.stringify(e)]));
  for (const entry of after.rows) {
    if (old.get(entry.row.id) !== JSON.stringify(entry)) writes.push({ type: "saveRow", entry });
    old.delete(entry.row.id);
  }
  for (const id of old.keys()) writes.push({ type: "deleteRow", id });
  const removed = new Set(before.removed.map((e) => e.row.id));
  for (const entry of after.removed)
    if (!removed.has(entry.row.id)) writes.push({ type: "saveRemoved", entry });
  const offBefore = new Set(before.daysOff);
  const offAfter = new Set(after.daysOff);
  for (const date of offAfter) if (!offBefore.has(date)) writes.push({ type: "addDayOff", date });
  for (const date of offBefore)
    if (!offAfter.has(date)) writes.push({ type: "removeDayOff", date });
  return writes;
}

/** The timetable rows over a per-user cache, for one service instance. */
export function createPersistentTimetableRows(backend: TimetableBackend): {
  timetableRows: TimetableRows;
  timetablePersistence: TimetablePersistence;
} {
  const rows = createTimetableRows();
  const loaded = new Map<string, Promise<void>>();
  const enqueue = createUserQueue();

  const load = (userId: string): Promise<void> => {
    let done = loaded.get(userId);
    if (!done) {
      done = backend.load(userId).then(
        (state) => rows.restore(userId, state),
        (err: unknown) => {
          loaded.delete(userId);
          throw failure("schedule.timetable_load_failed", err);
        },
      );
      loaded.set(userId, done);
    }
    return done;
  };

  const timetablePersistence: TimetablePersistence = {
    load,
    async begin(userId) {
      const release = await enqueue(userId);
      try {
        await load(userId);
      } catch (err) {
        release();
        throw err;
      }
      const before = rows.snapshot(userId);
      return {
        async commit() {
          try {
            const writes = diff(before, rows.snapshot(userId));
            if (writes.length > 0) await backend.save(userId, writes);
          } catch (err) {
            // Back to the last known rows, and read again: the outcome may be unknown.
            rows.restore(userId, before);
            loaded.delete(userId);
            throw failure("schedule.timetable_save_failed", err);
          } finally {
            release();
          }
        },
        discard() {
          rows.restore(userId, before);
          release();
        },
      };
    },
  };

  return { timetableRows: rows, timetablePersistence };
}
