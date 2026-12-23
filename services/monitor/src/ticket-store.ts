/**
 * Reason tickets and their urgent messages, kept over a restart of `monitor`: without them a block
 * that was already reported is reported again (spec 12). A ticket and its message are one stored
 * record, so neither is ever stored without the other's state.
 *
 * Every change is also written ahead to a journal that does not depend on the database, so that one
 * made while the database is down is not lost when `monitor` restarts before it is stored.
 */
import { randomUUID } from "node:crypto";
import { createDurableStore } from "./durable-store";
import type { Backend } from "./durable-store";
import type { ReasonTicket, TicketStore, UrgentMessage, UrgentStore } from "./monitoring";

export interface StoredTicket {
  signalRef: string;
  /** Counts the changes of this record; the higher one is the newer state. */
  rev: number;
  ticket: ReasonTicket;
  urgent?: UrgentMessage;
}

export type TicketBackend = Backend<StoredTicket>;

export interface TicketEntry {
  /** The process that wrote the entry; it applies its own entries itself. */
  writer: string;
  record: StoredTicket;
}

export interface TicketJournal {
  /** Resolves with the id of the entry once it survives a restart. */
  append(entry: TicketEntry): Promise<number>;
  read(): Promise<{ id: number; entry: TicketEntry }[]>;
  /** Removing an entry that is gone is not an error. */
  remove(id: number): Promise<void>;
}

export function createDurableTicketStores(
  backend: TicketBackend,
  onError: (err: unknown) => void,
  journal: TicketJournal,
): { tickets: TicketStore; urgent: UrgentStore } {
  const writer = randomUUID();
  type Pending = { signalRef: string; id: Promise<number | undefined> };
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
    const rows = new Map((await backend.load()).map((r) => [r.signalRef, r]));
    const left = (await journal.read()).filter(({ entry }) => entry.writer !== writer);
    const changed = new Set<string>();
    for (const { record } of left.map((l) => l.entry)) {
      const known = rows.get(record.signalRef);
      if (known && known.rev >= record.rev) continue;
      rows.set(record.signalRef, record);
      changed.add(record.signalRef);
    }
    for (const signalRef of changed) await backend.save(rows.get(signalRef)!);
    for (const { id } of left) await remove(id);
    return [...rows.values()];
  };

  const records = createDurableStore<StoredTicket>(
    (r) => r.signalRef,
    {
      load,
      async save(record) {
        // Only what was journaled before this write is in it.
        const covered = [...pending].filter((p) => p.signalRef === record.signalRef);
        await backend.save(record);
        for (const p of covered) {
          pending.delete(p);
          const id = await p.id;
          if (id !== undefined) await remove(id);
        }
      },
      delete: (signalRef) => backend.delete(signalRef),
    },
    onError,
  );

  const put = (signalRef: string, change: Pick<StoredTicket, "ticket" | "urgent">) => {
    const record = { signalRef, rev: (records.get(signalRef)?.rev ?? 0) + 1, ...change };
    const id = journal.append({ writer, record }).catch((err: unknown) => {
      onError(err);
      return undefined;
    });
    pending.add({ signalRef, id });
    records.put(record);
  };
  /** Oldest first, whatever order the database returned them in. */
  const all = () =>
    records.all().sort((a, b) => a.ticket.createdAt.localeCompare(b.ticket.createdAt));
  const putUrgent = (urgent: UrgentMessage) => {
    const known = all().find((r) => r.ticket.id === urgent.ticketId);
    if (known) put(known.signalRef, { ticket: known.ticket, urgent });
  };

  return {
    tickets: {
      add: (ticket) => put(ticket.signalRef, { ticket }),
      save: (ticket) => {
        const known = records.get(ticket.signalRef);
        if (known?.ticket.id !== ticket.id) return;
        // Not the whole stored record: its revision must not replace the new one.
        put(ticket.signalRef, { ticket, ...(known.urgent ? { urgent: known.urgent } : {}) });
      },
      hasRef: (signalRef) => records.get(signalRef) !== undefined,
      get: (userId, id) =>
        all().find((r) => r.ticket.id === id && r.ticket.userId === userId)?.ticket,
      all: () => all().map((r) => r.ticket),
      ready: records.ready,
      journaled: async () => void (await Promise.all([...pending].map((p) => p.id))),
      flush: records.flush,
    },
    urgent: {
      add: putUrgent,
      save: putUrgent,
      all: () => all().flatMap((r) => (r.urgent ? [r.urgent] : [])),
    },
  };
}
