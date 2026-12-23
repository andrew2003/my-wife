/** What is written ahead to JetStream, which a database outage does not touch. */
import { ensureStream, jetstreamName, subject } from "@my-wife/service-kit";
import type { BreakJournal } from "./break-store";
import type { StartJournal } from "./session-starts";
import type { TicketJournal } from "./ticket-store";

type NatsConnection = Parameters<typeof ensureStream>[0];

/** `no message found`: the sequence number was removed. */
const NO_MESSAGE = 10037;

const isGone = (err: unknown) =>
  (err as { api_error?: { err_code?: number } }).api_error?.err_code === NO_MESSAGE;

export const createStartJournal = (nats: NatsConnection, prefix: string): Promise<StartJournal> =>
  createJournal(
    nats,
    jetstreamName("MONITOR_START_JOURNAL", prefix),
    subject(prefix, "journal.monitor.start"),
  );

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

async function createJournal<E>(nats: NatsConnection, stream: string, to: string) {
  await ensureStream(nats, { name: stream, subjects: [to] });
  const jsm = await nats.jetstreamManager();
  const js = nats.jetstream();
  return {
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
          found.push({ id, entry: msg.json<E>() });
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
}
