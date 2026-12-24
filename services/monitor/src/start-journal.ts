/** What is written ahead to JetStream, which a database outage does not touch. */
import { ensureStream, jetstreamName, subject } from "@my-wife/service-kit";
import type { BreakJournal } from "./break-store";
import type { StartEntry, StartJournal } from "./session-starts";
import type { TicketJournal } from "./ticket-store";

type NatsConnection = Parameters<typeof ensureStream>[0];

/** `no message found`: the sequence number was removed. */
const NO_MESSAGE = 10037;

const isGone = (err: unknown) =>
  (err as { api_error?: { err_code?: number } }).api_error?.err_code === NO_MESSAGE;

/** `onBadEntry` gets the sequence number only: the content is not fit to be logged. */
export const createStartJournal = (
  nats: NatsConnection,
  prefix: string,
  onBadEntry: (id: number) => void = () => {},
): Promise<StartJournal> =>
  createJournal(
    nats,
    jetstreamName("MONITOR_START_JOURNAL", prefix),
    subject(prefix, "journal.monitor.start"),
    { accepts: isStartEntry, onBadEntry },
  );

const optional = (value: unknown, is: (v: unknown) => boolean) => value === undefined || is(value);
const isTime = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));

function isStartEntry(entry: unknown): entry is StartEntry {
  if (typeof entry !== "object" || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.writer === "string" &&
    typeof e.userId === "string" &&
    typeof e.sessionId === "string" &&
    optional(e.startedAt, isTime) &&
    optional(e.heartbeats, (v) => typeof v === "boolean")
  );
}

export const createTicketJournal = (nats: NatsConnection, prefix: string): Promise<TicketJournal> =>
  createJournal(
    nats,
    jetstreamName("MONITOR_TICKET_JOURNAL", prefix),
    subject(prefix, "journal.monitor.ticket"),
  );

export const createBreakJournal = (nats: NatsConnection, prefix: string): Promise<BreakJournal> =>
  createJournal(
    nats,
    jetstreamName("MONITOR_BREAK_JOURNAL", prefix),
    subject(prefix, "journal.monitor.break"),
  );

interface EntryCheck<E> {
  accepts: (entry: unknown) => entry is E;
  onBadEntry: (id: number) => void;
}

async function createJournal<E>(
  nats: NatsConnection,
  stream: string,
  to: string,
  check?: EntryCheck<E>,
) {
  await ensureStream(nats, { name: stream, subjects: [to] });
  const jsm = await nats.jetstreamManager();
  const js = nats.jetstream();
  /** Undefined for an entry that cannot be read; without a check any JSON is taken. */
  const parse = (json: () => unknown): { entry: E } | undefined => {
    if (!check) return { entry: json() as E };
    let entry: unknown;
    try {
      entry = json();
    } catch {
      return undefined;
    }
    return check.accepts(entry) ? { entry } : undefined;
  };
  const journal = {
    async append(entry: E) {
      return (await js.publish(to, JSON.stringify(entry))).seq;
    },
    async read() {
      // Stored entries are few: each one is removed as soon as the database has it.
      const { first_seq, last_seq, messages } = (await jsm.streams.info(stream)).state;
      const found: { id: number; entry: E }[] = [];
      for (let id = first_seq; messages > 0 && id <= last_seq; id++) {
        try {
          const msg = await jsm.streams.getMessage(stream, { seq: id });
          const parsed = parse(() => msg.json());
          if (parsed) {
            found.push({ id, entry: parsed.entry });
          } else {
            check?.onBadEntry(id);
            // It will never be readable, and would fail or be met again on every load.
            await journal.remove(id);
          }
        } catch (err) {
          if (!isGone(err)) throw err;
        }
      }
      return found;
    },
    async remove(id: number) {
      try {
        await jsm.streams.deleteMessage(stream, id);
      } catch (err) {
        // Asked again for an entry already removed.
        const still = await jsm.streams.getMessage(stream, { seq: id }).then(
          () => true,
          (e: unknown) => !isGone(e),
        );
        if (still) throw err;
      }
    },
  };
  return journal;
}
