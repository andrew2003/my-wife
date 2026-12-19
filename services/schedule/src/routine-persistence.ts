import type { RoutineDef, RoutineDefStore } from "./routine-defs";
import { createMemoryRoutineStore, type LevelChange, type RoutineStore } from "./routines";

export interface RoutineRows {
  /** In the order the routines were created. */
  defs: RoutineDef[];
  changes: LevelChange[];
}

/** Durable rows of routine definitions and pending level changes, one user at a time. */
export interface RoutineBackend {
  load(userId: string): Promise<RoutineRows>;
  saveDef(def: RoutineDef): Promise<void>;
  deleteDef(userId: string, id: string): Promise<void>;
  saveChange(change: LevelChange): Promise<void>;
  deleteChange(userId: string, routineId: string): Promise<void>;
}

/** Loads a user before the synchronous stores are read, and confirms their writes. */
export interface RoutinePersistence {
  load(userId: string): Promise<void>;
  /** Resolves when every write of the user is durable; rejects when one was lost. */
  flush(userId: string): Promise<void>;
}

interface UserRows {
  loaded: Promise<void>;
  defs: Map<string, RoutineDef>;
  changes: Map<string, LevelChange>;
  /** Writes run one after another; after a failed one the later ones are skipped. */
  tail: Promise<void>;
}

/**
 * The routine stores over a write-through cache, for one service instance. Check-ins and sent
 * reminders are not definitions and stay in memory.
 */
export function createPersistentRoutineStores(backend: RoutineBackend): {
  routineDefStore: RoutineDefStore;
  routineStore: RoutineStore;
  routinePersistence: RoutinePersistence;
} {
  const users = new Map<string, UserRows>();

  const rowsOf = (userId: string): UserRows => {
    const rows = users.get(userId);
    if (!rows) throw new Error("routines_not_loaded");
    return rows;
  };
  const write = (rows: UserRows, op: () => Promise<void>) => {
    rows.tail = rows.tail.then(op);
    // The failure is reported by `flush`; this only keeps it from being unhandled until then.
    rows.tail.catch(() => undefined);
  };

  const routinePersistence: RoutinePersistence = {
    async load(userId) {
      let rows = users.get(userId);
      if (!rows) {
        const fresh: UserRows = {
          loaded: Promise.resolve(),
          defs: new Map(),
          changes: new Map(),
          tail: Promise.resolve(),
        };
        fresh.loaded = backend.load(userId).then(
          ({ defs, changes }) => {
            for (const d of defs) fresh.defs.set(d.id, d);
            for (const c of changes) fresh.changes.set(c.routineId, c);
          },
          (err: unknown) => {
            users.delete(userId);
            throw err;
          },
        );
        users.set(userId, (rows = fresh));
      }
      await rows.loaded;
    },
    async flush(userId) {
      const rows = users.get(userId);
      try {
        await rows?.tail;
      } catch (err) {
        // The cache is ahead of the database: forget it, so the next request reads again.
        if (users.get(userId) === rows) users.delete(userId);
        throw err;
      }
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
      const copy = structuredClone(def);
      rows.defs.set(copy.id, copy);
      write(rows, () => backend.saveDef(copy));
    },
    remove: (userId, id) => {
      const rows = rowsOf(userId);
      if (rows.defs.delete(id)) write(rows, () => backend.deleteDef(userId, id));
    },
  };

  const routineStore: RoutineStore = {
    ...createMemoryRoutineStore(),
    getChange: (userId, routineId) => rowsOf(userId).changes.get(routineId),
    putChange: (change) => {
      const rows = rowsOf(change.userId);
      const copy = structuredClone(change);
      rows.changes.set(copy.routineId, copy);
      write(rows, () => backend.saveChange(copy));
    },
    deleteChange: (userId, routineId) => {
      const rows = rowsOf(userId);
      if (rows.changes.delete(routineId)) {
        write(rows, () => backend.deleteChange(userId, routineId));
      }
    },
  };

  return { routineDefStore, routineStore, routinePersistence };
}
