/** A map written through to a database, so that what `monitor` must not forget survives a restart. */

export interface DurableStore<T> {
  put(value: T): void;
  remove(key: string): void;
  get(key: string): T | undefined;
  all(): T[];
  /** False until the stored values are known. */
  ready(): boolean;
  /** Runs `apply` once the stored values are known: at once when they are. */
  whenReady(apply: () => void): void;
  /**
   * Loads the stored values if that has not worked yet, then writes what is not stored; never
   * throws, what failed is tried again next time.
   */
  flush(): Promise<void>;
}

export interface Backend<T> {
  /** Also prepares the storage; called again until it succeeds. */
  load(): Promise<T[]>;
  save(value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

export function createMemoryStore<T>(keyOf: (value: T) => string): DurableStore<T> {
  const rows = new Map<string, T>();
  return {
    put: (v) => void rows.set(keyOf(v), v),
    remove: (key) => void rows.delete(key),
    get: (key) => rows.get(key),
    all: () => [...rows.values()],
    ready: () => true,
    whenReady: (apply) => apply(),
    flush: async () => {},
  };
}

/**
 * The memory store written through to a backend. It starts empty and works without the database:
 * an outage delays loading and writes, never a heartbeat.
 */
export function createDurableStore<T>(
  keyOf: (value: T) => string,
  backend: Backend<T>,
  onError: (err: unknown) => void,
): DurableStore<T> {
  const memory = createMemoryStore(keyOf);
  const dirty = new Set<string>();
  const waiting: (() => void)[] = [];
  let loaded = false;

  const load = async () => {
    for (const stored of await backend.load()) {
      // A value written again meanwhile never replaces what was stored first.
      const mine = memory.get(keyOf(stored));
      memory.put({ ...mine, ...stored });
    }
    loaded = true;
    for (const apply of waiting.splice(0)) apply();
  };

  const pass = async () => {
    if (!loaded) {
      // Writing before this could overwrite a stored value.
      try {
        await load();
      } catch (err) {
        return onError(err);
      }
    }
    for (const key of [...dirty]) {
      dirty.delete(key);
      const v = memory.get(key);
      try {
        await (v ? backend.save(v) : backend.delete(key));
      } catch (err) {
        dirty.add(key);
        onError(err);
      }
    }
  };

  // One pass at a time, and at most one more queued behind it.
  let running: Promise<void> | undefined;
  let again = false;
  const flush = () => {
    again = true;
    running ??= (async () => {
      while (again) {
        again = false;
        await pass();
      }
      running = undefined;
    })();
    return running;
  };
  const changed = (key: string) => {
    dirty.add(key);
    void flush();
  };

  return {
    ...memory,
    put: (v) => {
      memory.put(v);
      changed(keyOf(v));
    },
    remove: (key) => {
      memory.remove(key);
      changed(key);
    },
    ready: () => loaded,
    whenReady: (apply) => (loaded ? apply() : void waiting.push(apply)),
    flush,
  };
}
