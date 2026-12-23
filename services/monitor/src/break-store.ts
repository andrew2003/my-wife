/**
 * Pauses of monitoring kept over a restart of `monitor`: without them a ticket restored from the
 * database escalates during a pause the user is still in (spec 21, section 3).
 */
import { createJournaledStore } from "./journaled-store";
import type { Journal, JournalEntry } from "./journaled-store";
import type { Backend } from "./durable-store";
import type { Break, BreakStore } from "./monitoring";

export interface StoredBreak {
  /** Counts the changes of this record; the higher one is the newer state. */
  rev: number;
  /** `removed` marks a pause that was undone; kept so a journal entry cannot bring it back. */
  pause: Break & { removed?: boolean };
}

export type BreakBackend = Backend<StoredBreak>;
export type BreakEntry = JournalEntry<StoredBreak>;
export type BreakJournal = Journal<StoredBreak>;

export function createDurableBreakStore(
  backend: BreakBackend,
  onError: (err: unknown) => void,
  journal: BreakJournal,
): BreakStore {
  const records = createJournaledStore<StoredBreak>((r) => r.pause.id, backend, journal, onError);
  const put = (pause: StoredBreak["pause"]) => records.put(pause.id, (rev) => ({ rev, pause }));
  return {
    add: put,
    save: (b) => {
      if (records.get(b.id)) put(b);
    },
    remove: (id) => {
      const known = records.get(id);
      if (known) put({ ...known.pause, removed: true });
    },
    /** Oldest first, whatever order the database returned them in. */
    all: () =>
      records
        .all()
        .flatMap((r) => (r.pause.removed ? [] : [r.pause]))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    ready: records.ready,
    whenReady: records.whenReady,
    journaled: records.journaled,
    flush: records.flush,
  };
}
