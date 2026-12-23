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
  /** Writes what is not stored yet; never throws, a failed write is tried again next time. */
  flush(): Promise<void>;
}

export interface SignalBackend {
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
    flush: async () => {},
  };
}

/**
 * The memory store written through to a backend. Loaded once at the start; a database outage
 * delays the writes but never a fault.
 */
export async function createDurableSignalStore(
  backend: SignalBackend,
  onError: (err: unknown) => void,
): Promise<SignalStore> {
  const memory = createMemorySignalStore();
  for (const s of await backend.load()) memory.put(s);
  const dirty = new Set<string>();
  let writing = Promise.resolve();
  const write = async () => {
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
  // One write pass at a time, so the latest state of a signal is the one that stays.
  const flush = () => (writing = writing.then(write));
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
    flush,
  };
}
