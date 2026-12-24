/**
 * `notify.reply_received` of the deployed service: the check-in buttons (spec 22 section 6). A lost
 * tap would cost the user a fault, so the replies are kept in JetStream until they are handled.
 */
import { parseEvent } from "@my-wife/contracts";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  ensureStream,
  jetstreamName,
  startDurableConsumer,
  subject,
  UndeliverableMessageError,
  type DeliveryLog,
  type RedeliveryPolicy,
} from "@my-wife/service-kit";

type NatsConnection = Parameters<typeof ensureStream>[0];

const REPLY_RECEIVED_SUBJECT = "notify.reply_received";
const DURABLE = "schedule-reply";

const replyStream = (prefix: string) => jetstreamName("NOTIFY_REPLIES", prefix);

export async function startReplyConsumer(opts: {
  nats: NatsConnection;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: DeliveryLog;
  policy?: RedeliveryPolicy;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, handler, log, policy } = opts;
  const filterSubject = subject(prefix, REPLY_RECEIVED_SUBJECT);
  await ensureStream(nats, { name: replyStream(prefix), subjects: [filterSubject] });
  await ensureStream(nats, {
    name: jetstreamName("SCHEDULE_REPLIES_DEAD", prefix),
    subjects: [subject(prefix, "dead.schedule.>")],
  });
  return startDurableConsumer({
    nats,
    stream: replyStream(prefix),
    durable: DURABLE,
    filterSubject,
    deadLetterSubject: subject(prefix, "dead.schedule.reply"),
    policy,
    log,
    handle: async (msg) => {
      let json: unknown;
      try {
        json = JSON.parse(msg.string());
      } catch {
        throw new UndeliverableMessageError("invalid_json");
      }
      const parsed = parseEvent(json);
      if (!parsed.success || parsed.data.type !== REPLY_RECEIVED_SUBJECT) {
        throw new UndeliverableMessageError("invalid_event");
      }
      await handler(parsed.data);
    },
  });
}

/**
 * Whether every reply stored up to `upTo` has been handled: nothing is left, or the oldest one not
 * yet acknowledged was stored later. Throws when the bus cannot answer.
 */
export function createReplyDrainCheck(
  nats: NatsConnection,
  prefix: string,
): (upTo: Date) => Promise<boolean> {
  return async (upTo) => {
    const jsm = await nats.jetstreamManager();
    const stream = replyStream(prefix);
    const info = await jsm.consumers.info(stream, DURABLE);
    if (info.num_pending === 0 && info.num_ack_pending === 0) return true;
    const oldest = await jsm.streams.getMessage(stream, { seq: info.ack_floor.stream_seq + 1 });
    return oldest.time.getTime() > upTo.getTime();
  };
}
