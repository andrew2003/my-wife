import type { RoutineDef, RoutineDefStore } from "./routine-defs";
import { createMemoryRoutineStore, type LevelChange, type RoutineStore } from "./routines";

export interface RoutineRows {
  /** In the order the routines were created. */
  defs: RoutineDef[];
  changes: LevelChange[];
}

export type RoutineWrite =
  | { type: "saveDef"; def: RoutineDef }
  | { type: "deleteDef"; id: string }
  | { type: "saveChange"; change: LevelChange }
  | { type: "deleteChange"; routineId: string };

/** Durable rows of routine definitions and pending level changes, one user at a time. */
export interface RoutineBackend {
  load(userId: string): Promise<RoutineRows>;
  /** Applies the writes in order, all or none. */
  save(userId: string, writes: readonly RoutineWrite[]): Promise<void>;
}

/** The writes of one request. */
export interface RoutineUnit {
  /** Resolves when the writes are durable; rejects when none of them was saved. */
  commit(): Promise<void>;
  /** Drops the writes. */
  discard(): void;
}

/** Loads a user before the synchronous stores are read, and saves their writes. */
export interface RoutinePersistence {
  load(userId: string): Promise<void>;
  /**
   * Starts the writes of one request. Units of one user run one after another, so none reads
   * what another has not saved yet. The unit must be committed or discarded.
   */
  begin(userId: string): Promise<RoutineUnit>;
}

interface UserRows {
  loaded: Promise<void>;
  defs: Map<string, RoutineDef>;
  changes: Map<string, LevelChange>;
  /** Writes of the open unit; undefined while no unit is open. */
  pending?: RoutineWrite[];
}

/**
 * A coded error without the cause: a database error carries the query and its parameters,
 * which hold user data and must reach neither the response nor the logs.
 */
export function failure(code: string, err: unknown): Error {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | undefined;
  const dbCode = e?.cause?.code ?? e?.code;
  return Object.assign(new Error(code), {
    code,
    ...(typeof dbCode === "string" ? { dbCode } : {}),
  });
}

/** Runs the units of one user one after another; resolves with the release of the slot. */
export function createUserQueue(): (userId: string) => Promise<() => void> {
  /** Settles when the last unit of a user is over. */
  const queues = new Map<string, Promise<void>>();
  return async (userId) => {
    const previous = queues.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    queues.set(
      userId,
      previous.then(() => done),
    );
    await previous;
    return release;
  };
}

/**
 * The routine stores over a cache, for one service instance. Check-ins and sent reminders are
 * not definitions and stay in memory.
 */
export function createPersistentRoutineStores(backend: RoutineBackend): {
  routineDefStore: RoutineDefStore;
  routineStore: RoutineStore;
  routinePersistence: RoutinePersistence;
} {
  const users = new Map<string, UserRows>();
  const enqueue = createUserQueue();

  const rowsOf = (userId: string): UserRows => {
    const rows = users.get(userId);
    if (!rows) throw new Error("routines_not_loaded");
    return rows;
  };
  const writesOf = (rows: UserRows): RoutineWrite[] => {
    if (!rows.pending) throw new Error("routines_write_outside_request");
    return rows.pending;
  };

  const load = async (userId: string): Promise<UserRows> => {
    let rows = users.get(userId);
    if (!rows) {
      const fresh: UserRows = { loaded: Promise.resolve(), defs: new Map(), changes: new Map() };
      fresh.loaded = backend.load(userId).then(
        ({ defs, changes }) => {
          for (const d of defs) fresh.defs.set(d.id, d);
          for (const c of changes) fresh.changes.set(c.routineId, c);
        },
        (err: unknown) => {
          users.delete(userId);
          throw failure("schedule.routines_load_failed", err);
        },
      );
      users.set(userId, (rows = fresh));
    }
    await rows.loaded;
    return rows;
  };

  const routinePersistence: RoutinePersistence = {
    async load(userId) {
      await load(userId);
    },
    async begin(userId) {
      const release = await enqueue(userId);
      let rows: UserRows;
      try {
        rows = await load(userId);
      } catch (err) {
        release();
        throw err;
      }
      const writes: RoutineWrite[] = [];
      rows.pending = writes;
      // The cache is ahead of the database when writes are lost: forget it and read again.
      const forget = () => {
        if (writes.length > 0) users.delete(userId);
      };
      return {
        async commit() {
          rows.pending = undefined;
          try {
            if (writes.length > 0) await backend.save(userId, writes);
          } catch (err) {
            forget();
            throw failure("schedule.routines_save_failed", err);
          } finally {
            release();
          }
        },
        discard() {
          rows.pending = undefined;
          forget();
          release();
        },
      };
    },
  };

  const routineDefStore: RoutineDefStore = {
    list: (userId) => [...rowsOf(userId).defs.values()].map((d) => ({ ...d })),
    get: (userId, id) => {
      const d = rowsOf(userId).defs.get(id);
      return d ? { ...d } : undefined;
    },
    put: (def) => {
      const rows = rowsOf(def.userId);
      const writes = writesOf(rows);
      const copy = structuredClone(def);
      rows.defs.set(copy.id, copy);
      writes.push({ type: "saveDef", def: copy });
    },
    remove: (userId, id) => {
      const rows = rowsOf(userId);
      const writes = writesOf(rows);
      if (rows.defs.delete(id)) writes.push({ type: "deleteDef", id });
    },
  };

  const routineStore: RoutineStore = {
    ...createMemoryRoutineStore(),
    getChange: (userId, routineId) => rowsOf(userId).changes.get(routineId),
    putChange: (change) => {
      const rows = rowsOf(change.userId);
      const writes = writesOf(rows);
      const copy = structuredClone(change);
      rows.changes.set(copy.routineId, copy);
      writes.push({ type: "saveChange", change: copy });
    },
    deleteChange: (userId, routineId) => {
      const rows = rowsOf(userId);
      const writes = writesOf(rows);
      if (rows.changes.delete(routineId)) writes.push({ type: "deleteChange", routineId });
    },
  };

  return { routineDefStore, routineStore, routinePersistence };
}
