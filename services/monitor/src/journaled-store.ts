/**
 * A durable store whose every change is also written ahead to a journal that does not depend on the
 * database, so that one made while the database is down is not lost when `monitor` restarts before
 * it is stored. Each change of a record counts its revision up; the higher one is the newer state.
 */
import { randomUUID } from "node:crypto";
import { createDurableStore } from "./durable-store";
import type { Backend, DurableStore } from "./durable-store";

export interface JournalEntry<R> {
  /** The process that wrote the entry; it applies its own entries itself. */
  writer: string;
  record: R;
}

export interface Journal<R> {
  /** Resolves with the id of the entry once it survives a restart. */
  append(entry: JournalEntry<R>): Promise<number>;
  read(): Promise<{ id: number; entry: JournalEntry<R> }[]>;
  /** Removing an entry that is gone is not an error. */
  remove(id: number): Promise<void>;
}

export type JournaledStore<R> = Pick<
  DurableStore<R>,
  "get" | "all" | "ready" | "whenReady" | "flush"
> & {
  /** Stores what `next` makes of the key's following revision. */
  put(key: string, next: (rev: number) => R): void;
  /** Resolves once every change so far survives a restart, or could not be written; never rejects. */
  journaled(): Promise<void>;
};

export function createJournaledStore<R extends { rev: number }>(
  keyOf: (record: R) => string,
  backend: Backend<R>,
  journal: Journal<R>,
  onError: (err: unknown) => void,
): JournaledStore<R> {
  const writer = randomUUID();
  type Pending = { key: string; id: Promise<number | undefined> };
  const pending = new Set<Pending>();

  const remove = async (id: number) => {
    try {
      await journal.remove(id);
    } catch (err) {
      // Left behind, its revision is not newer than the stored one, so it changes nothing.
      onError(err);
    }
  };

  /** Loading first stores what an earlier process journaled and could not store. */
  const load = async () => {
    const rows = new Map((await backend.load()).map((r) => [keyOf(r), r]));
    const left = (await journal.read()).filter(({ entry }) => entry.writer !== writer);
    const changed = new Set<string>();
    for (const { record } of left.map((l) => l.entry)) {
      const known = rows.get(keyOf(record));
      if (known && known.rev >= record.rev) continue;
      rows.set(keyOf(record), record);
      changed.add(keyOf(record));
    }
    for (const key of changed) await backend.save(rows.get(key)!);
    for (const { id } of left) await remove(id);
    return [...rows.values()];
  };

  const records = createDurableStore<R>(
    keyOf,
    {
      load,
      async save(record) {
        // Only what was journaled before this write is in it.
        const covered = [...pending].filter((p) => p.key === keyOf(record));
        await backend.save(record);
        for (const p of covered) {
          pending.delete(p);
          const id = await p.id;
          if (id !== undefined) await remove(id);
        }
      },
      delete: (key) => backend.delete(key),
    },
    onError,
  );

  return {
    get: records.get,
    all: records.all,
    ready: records.ready,
    whenReady: records.whenReady,
    flush: records.flush,
    put(key, next) {
      const record = next((records.get(key)?.rev ?? 0) + 1);
      const id = journal.append({ writer, record }).catch((err: unknown) => {
        onError(err);
        return undefined;
      });
      pending.add({ key, id });
      records.put(record);
    },
    journaled: async () => void (await Promise.all([...pending].map((p) => p.id))),
  };
}
