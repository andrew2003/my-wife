/**
 * The fault signals whose end `rules` has not been told yet. Unlike sessions and tickets they
 * outlive a restart of `monitor`, or the evidence period of the fault would stay open (ADR 0137).
 */
import type { TicketSignal } from "@my-wife/contracts";

export interface OpenSignal {
  signalRef: string;
  userId: string;
  /** The block id for a late start. */
  sessionId: string;
  signal: TicketSignal;
  occurredAt: string;
  /** Late start only: the end of the block, the latest the signal can last. */
  blockEndsAt?: string;
  /** Set once the end is known; the signal is removed when `rules` was told. */
  endedAt?: string;
}

export interface SignalStore {
  put(s: OpenSignal): void;
  remove(signalRef: string): void;
  get(signalRef: string): OpenSignal | undefined;
  all(): OpenSignal[];
  /** False until the stored signals are known; nothing is announced before. */
  ready(): boolean;
  /** Runs `apply` once the stored signals are known: at once when they are. */
  whenReady(apply: () => void): void;
  /**
   * Loads the stored signals if that has not worked yet, then writes what is not stored; never
   * throws, what failed is tried again next time.
   */
  flush(): Promise<void>;
}

export interface SignalBackend {
  /** Also prepares the storage; called again until it succeeds. */
  load(): Promise<OpenSignal[]>;
  save(s: OpenSignal): Promise<void>;
  delete(signalRef: string): Promise<void>;
}

export function createMemorySignalStore(): SignalStore {
  const rows = new Map<string, OpenSignal>();
  return {
    put: (s) => void rows.set(s.signalRef, s),
    remove: (ref) => void rows.delete(ref),
    get: (ref) => rows.get(ref),
    all: () => [...rows.values()],
    ready: () => true,
    whenReady: (apply) => apply(),
    flush: async () => {},
  };
}

/**
 * The memory store written through to a backend. It starts empty and works without the database:
 * an outage delays loading, writes and announcements, never a fault or a heartbeat.
 */
export function createDurableSignalStore(
  backend: SignalBackend,
  onError: (err: unknown) => void,
): SignalStore {
  const memory = createMemorySignalStore();
  const dirty = new Set<string>();
  const waiting: (() => void)[] = [];
  let loaded = false;

  const load = async () => {
    for (const stored of await backend.load()) {
      // A signal opened again meanwhile never replaces the end that was stored first.
      const mine = memory.get(stored.signalRef);
      memory.put({ ...mine, ...stored });
    }
    loaded = true;
    for (const apply of waiting.splice(0)) apply();
  };

  const pass = async () => {
    if (!loaded) {
      // Writing before this could overwrite a stored end.
      try {
        await load();
      } catch (err) {
        return onError(err);
      }
    }
    for (const ref of [...dirty]) {
      dirty.delete(ref);
      const s = memory.get(ref);
      try {
        await (s ? backend.save(s) : backend.delete(ref));
      } catch (err) {
        dirty.add(ref);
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
  const changed = (ref: string) => {
    dirty.add(ref);
    void flush();
  };

  return {
    ...memory,
    put: (s) => {
      memory.put(s);
      changed(s.signalRef);
    },
    remove: (ref) => {
      memory.remove(ref);
      changed(ref);
    },
    ready: () => loaded,
    whenReady: (apply) => (loaded ? apply() : void waiting.push(apply)),
    flush,
  };
}
