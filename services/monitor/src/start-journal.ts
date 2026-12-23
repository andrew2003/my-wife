/** The session starts written ahead to JetStream, which a database outage does not touch. */
import { ensureStream, jetstreamName, subject } from "@my-wife/service-kit";
import type { StartEntry, StartJournal } from "./session-starts";

type NatsConnection = Parameters<typeof ensureStream>[0];

/** `no message found`: the sequence number was removed. */
const NO_MESSAGE = 10037;

const isGone = (err: unknown) =>
  (err as { api_error?: { err_code?: number } }).api_error?.err_code === NO_MESSAGE;

export async function createStartJournal(
  nats: NatsConnection,
  prefix: string,
): Promise<StartJournal> {
  const stream = jetstreamName("MONITOR_START_JOURNAL", prefix);
  const to = subject(prefix, "journal.monitor.start");
  await ensureStream(nats, { name: stream, subjects: [to] });
  const jsm = await nats.jetstreamManager();
  const js = nats.jetstream();
  return {
    async append(entry) {
      return (await js.publish(to, JSON.stringify(entry))).seq;
    },
    async read() {
      // Stored entries are few: each one is removed as soon as the database has it.
      const { first_seq, last_seq, messages } = (await jsm.streams.info(stream)).state;
      const found: { id: number; entry: StartEntry }[] = [];
      for (let id = first_seq; messages > 0 && id <= last_seq; id++) {
        try {
          const msg = await jsm.streams.getMessage(stream, { seq: id });
          found.push({ id, entry: msg.json<StartEntry>() });
        } catch (err) {
          if (!isGone(err)) throw err;
        }
      }
      return found;
    },
    async remove(id) {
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
