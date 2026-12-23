/**
 * Reason tickets and their urgent messages, kept over a restart of `monitor`: without them a block
 * that was already reported is reported again (spec 12). A ticket and its message are one stored
 * record, so neither is ever stored without the other's state.
 */
import { createJournaledStore } from "./journaled-store";
import type { Journal, JournalEntry } from "./journaled-store";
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
export type TicketEntry = JournalEntry<StoredTicket>;
export type TicketJournal = Journal<StoredTicket>;

export function createDurableTicketStores(
  backend: TicketBackend,
  onError: (err: unknown) => void,
  journal: TicketJournal,
): { tickets: TicketStore; urgent: UrgentStore } {
  const records = createJournaledStore<StoredTicket>((r) => r.signalRef, backend, journal, onError);

  const put = (signalRef: string, change: Pick<StoredTicket, "ticket" | "urgent">) =>
    records.put(signalRef, (rev) => ({ signalRef, rev, ...change }));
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
      journaled: records.journaled,
      flush: records.flush,
    },
    urgent: {
      add: putUrgent,
      save: putUrgent,
      all: () => all().flatMap((r) => (r.urgent ? [r.urgent] : [])),
    },
  };
}
