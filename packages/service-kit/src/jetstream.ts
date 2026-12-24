/**
 * Durable event delivery on NATS JetStream. A stream stores what is published on its subjects,
 * also by a plain core NATS publish, until a consumer can take it. Delivery is at least once, so
 * handlers must be idempotent. A message that cannot be handled is moved to a dead-letter stream
 * and never discarded.
 */
import { createHash } from "node:crypto";
import {
  AckPolicy,
  DeliverPolicy,
  headers,
  nanos,
  StorageType,
  type ConsumerMessages,
  type NatsConnection,
} from "nats";

/** Technical delivery values, not business settings. */
export interface RedeliveryPolicy {
  /** Silence after which the server hands an unacknowledged message out again. */
  ackWaitMs: number;
  /** Failed deliveries after which a message is moved to the dead-letter stream. */
  maxDeliveries: number;
  /** Delay before each redelivery; the last one repeats. */
  backoffMs: readonly number[];
}

/** About a day of retries, so an outage of a dependency does not dead-letter good events. */
export const DEFAULT_REDELIVERY: RedeliveryPolicy = {
  ackWaitMs: 60_000,
  maxDeliveries: 300,
  backoffMs: [1_000, 5_000, 30_000, 120_000, 300_000],
};

/** Thrown by a handler for a message that no retry can fix. */
export class UndeliverableMessageError extends Error {}

export interface DurableMessage {
  subject: string;
  data: Uint8Array;
  string(): string;
  info: { deliveryCount: number; streamSequence: number };
  ack(): void;
  nak(millis?: number): void;
  working(): void;
}

export interface DeliveryLog {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** A stream name for one subject prefix; names cannot hold `.`, `*`, `>` or spaces. */
export function jetstreamName(base: string, prefix: string): string {
  if (!prefix) return base;
  const safe = prefix.replace(/[^A-Za-z0-9_-]/g, "_");
  if (safe === prefix) return `${base}-${safe}`;
  const hash = createHash("sha256").update(prefix).digest("hex").slice(0, 8);
  return `${base}-${safe}-${hash}`;
}

/** Runs one delivery and tells the server what became of it. */
export async function settleMessage(
  msg: DurableMessage,
  opts: {
    handle: (msg: DurableMessage) => Promise<void>;
    /** Stores a copy of the message; resolves only once the copy is safe. */
    deadLetter: (msg: DurableMessage, reason: string) => Promise<void>;
    policy: RedeliveryPolicy;
    log: DeliveryLog;
  },
): Promise<void> {
  const { policy, log } = opts;
  const { deliveryCount, streamSequence } = msg.info;
  const about = { subject: msg.subject, streamSequence, deliveryCount };
  const retryLater = () =>
    msg.nak(policy.backoffMs[Math.min(deliveryCount, policy.backoffMs.length) - 1]);
  const setAside = async (reason: string) => {
    try {
      await opts.deadLetter(msg, reason);
    } catch (err) {
      log.error({ ...about, err }, "dead letter failed; message kept");
      retryLater();
      return;
    }
    log.error({ ...about, reason }, "message moved to the dead-letter stream");
    msg.ack();
  };

  // Only a message that stopped the process, or could not be set aside, gets past the limit.
  if (deliveryCount > policy.maxDeliveries) return setAside("max_deliveries");

  const alive = setInterval(() => msg.working(), Math.ceil(policy.ackWaitMs / 2));
  try {
    await opts.handle(msg);
    msg.ack();
  } catch (err) {
    if (err instanceof UndeliverableMessageError) return await setAside(err.message);
    log.error({ ...about, err }, "event handler failed");
    if (deliveryCount >= policy.maxDeliveries) return await setAside("max_deliveries");
    retryLater();
  } finally {
    clearInterval(alive);
  }
}

/** `stream name already in use`: it exists with another configuration. */
const STREAM_EXISTS = 10058;

/** Creates a file-backed stream without age or size limit, or updates its subjects. */
export async function ensureStream(
  nats: NatsConnection,
  stream: { name: string; subjects: string[] },
): Promise<void> {
  const jsm = await nats.jetstreamManager();
  try {
    await jsm.streams.add({ ...stream, storage: StorageType.File });
  } catch (err) {
    if ((err as { api_error?: { err_code?: number } }).api_error?.err_code !== STREAM_EXISTS) {
      throw err;
    }
    await jsm.streams.update(stream.name, { subjects: stream.subjects });
  }
}

export interface DurableConsumerOptions {
  nats: NatsConnection;
  stream: string;
  /** Replicas with the same name share the messages. */
  durable: string;
  /** One subject, or several read in stream order by this one consumer. */
  filterSubject: string | readonly string[];
  /** Subject of an existing dead-letter stream for this consumer. */
  deadLetterSubject: string;
  handle: (msg: DurableMessage) => Promise<void>;
  policy?: RedeliveryPolicy;
  log: DeliveryLog;
}

const RESTART_DELAY_MS = 1_000;
/** `consumer already exists`: with another configuration. */
const CONSUMER_EXISTS = 10148;

/**
 * Consumes subjects of a stream, one message at a time, from a durable pull consumer that
 * starts at the oldest stored message. Resolves once the consumer exists.
 */
export async function startDurableConsumer(
  opts: DurableConsumerOptions,
): Promise<{ stop: () => Promise<void> }> {
  const { nats, stream, durable, log } = opts;
  const policy = opts.policy ?? DEFAULT_REDELIVERY;
  const js = nats.jetstream();

  const deadLetter = async (msg: DurableMessage, reason: string) => {
    const meta = headers();
    meta.set("reason", reason);
    meta.set("delivery-count", String(msg.info.deliveryCount));
    meta.set("source-sequence", String(msg.info.streamSequence));
    await js.publish(opts.deadLetterSubject, msg.data, {
      headers: meta,
      msgID: `${stream}-${durable}-${msg.info.streamSequence}`,
    });
  };

  const filter =
    typeof opts.filterSubject === "string"
      ? { filter_subject: opts.filterSubject }
      : { filter_subjects: [...opts.filterSubject] };

  const open = async () => {
    const jsm = await nats.jetstreamManager();
    try {
      await jsm.consumers.add(stream, {
        durable_name: durable,
        ...filter,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.All,
        ack_wait: nanos(policy.ackWaitMs),
        max_deliver: -1,
      });
    } catch (err) {
      const code = (err as { api_error?: { err_code?: number } }).api_error?.err_code;
      if (code !== CONSUMER_EXISTS || !filter.filter_subjects) throw err;
      // A durable made for one subject takes the others and keeps its position.
      await jsm.consumers.update(stream, durable, { ...filter, filter_subject: undefined });
    }
    const consumer = await js.consumers.get(stream, durable);
    return consumer.consume({ max_messages: 1, abort_on_missing_resource: true });
  };

  let messages: ConsumerMessages | undefined = await open();
  let stopped = false;
  const run = async () => {
    while (!stopped) {
      try {
        messages ??= await open();
        // Stopped while reopening: nothing would end the new iterator.
        if (stopped) await messages.close();
        for await (const msg of messages) {
          await settleMessage(msg, { handle: opts.handle, deadLetter, policy, log });
        }
      } catch (err) {
        if (!stopped) log.error({ err, stream, durable }, "consumer stopped; restarting");
      }
      messages = undefined;
      if (!stopped) await new Promise((resolve) => setTimeout(resolve, RESTART_DELAY_MS));
    }
  };
  const running = run();

  return {
    stop: async () => {
      stopped = true;
      await messages?.close();
      await running;
    },
  };
}
