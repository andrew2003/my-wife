import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";
import { AckPolicy, DeliverPolicy, nanos, type ConsumerConfig, type StreamConfig } from "nats";

/** Subjects notify consumes; publishers send them with a plain publish, the stream keeps them. */
export const NOTIFY_SUBJECTS = [
  "ask.*",
  "penalty.issued",
  "anomaly.resolved",
  "routine.reminder_due",
  "review.ready",
  "user.updated",
] as const;
/** Durable consumer name; replicas of notify share it so each event is handled once. */
export const NOTIFY_DURABLE = "notify";
const STREAM_BASE_NAME = "NOTIFY_EVENTS";

// Transport limits, not business settings.
const STREAM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STREAM_MAX_BYTES = 16 * 1024 * 1024;
const ACK_WAIT_MS = 30_000;
const REDELIVERY_DELAY_MS = 5_000;
const MAX_DELIVERIES = 10;

export interface EventMessage {
  string(): string;
  ack(): void;
  nak(millis?: number): void;
  term(): void;
}

/** The slice of a NATS connection the consumer needs; a `NatsConnection` satisfies it. */
export interface JetStreamNats {
  jetstreamManager(): Promise<{
    streams: {
      add(config: Partial<StreamConfig>): Promise<unknown>;
      update(name: string, config: Partial<StreamConfig>): Promise<unknown>;
    };
    consumers: { add(stream: string, config: Partial<ConsumerConfig>): Promise<unknown> };
  }>;
  jetstream(): {
    consumers: {
      get(
        stream: string,
        durable: string,
      ): Promise<{ consume(): Promise<AsyncIterable<EventMessage> & { stop(): void }> }>;
    };
  };
}

export interface NotifyEventHandlers {
  onAsk: (event: EventEnvelope) => Promise<void>;
  onAnomalyResolved: (event: EventEnvelope) => Promise<void>;
  onScheduleNotice: (event: EventEnvelope) => Promise<void>;
  onUserUpdated: (event: EventEnvelope) => Promise<void>;
  onPenaltyIssued: (event: EventEnvelope) => Promise<void>;
}

export interface ConsumerLog {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * Handles messages one at a time, in stream order. A handled event is acked, an invalid or
 * unexpected one is terminated, and a handler failure is redelivered later. Handlers must be
 * idempotent. Resolves when the message iterator ends.
 */
export async function consumeNotifyEvents(
  messages: AsyncIterable<EventMessage>,
  handlers: NotifyEventHandlers,
  log: ConsumerLog,
): Promise<void> {
  for await (const msg of messages) {
    let event: EventEnvelope | undefined;
    try {
      const parsed = parseEvent(JSON.parse(msg.string()));
      if (parsed.success) event = parsed.data;
    } catch {
      // Not JSON: terminated below.
    }
    const handler = event?.type.startsWith("ask.")
      ? handlers.onAsk
      : event?.type === "anomaly.resolved"
        ? handlers.onAnomalyResolved
        : event?.type === "routine.reminder_due" || event?.type === "review.ready"
          ? handlers.onScheduleNotice
          : event?.type === "user.updated"
            ? handlers.onUserUpdated
            : event?.type === "penalty.issued"
              ? handlers.onPenaltyIssued
              : undefined;
    if (!event || !handler) {
      log.warn({}, "dropped invalid event");
      msg.term();
      continue;
    }
    try {
      await handler(event);
      msg.ack();
    } catch (err) {
      log.error({ err, type: event.type }, "event handler failed");
      msg.nak(REDELIVERY_DELAY_MS);
    }
  }
}

/**
 * Ensures the stream (one per subject prefix) and the durable consumer, then consumes. Events
 * published while notify is disconnected wait in the stream. `done` resolves when consuming
 * ends, which `stop` causes.
 */
export async function startNotifyConsumer(opts: {
  nats: JetStreamNats;
  prefix: string;
  handlers: NotifyEventHandlers;
  log: ConsumerLog;
}): Promise<{ stop(): void; done: Promise<void> }> {
  const name = opts.prefix
    ? `${STREAM_BASE_NAME}_${opts.prefix.replace(/[^A-Za-z0-9_-]/g, "_")}`
    : STREAM_BASE_NAME;
  const stream = {
    name,
    subjects: NOTIFY_SUBJECTS.map((s) => subject(opts.prefix, s)),
    max_age: nanos(STREAM_MAX_AGE_MS),
    max_bytes: STREAM_MAX_BYTES,
  };
  const manager = await opts.nats.jetstreamManager();
  try {
    await manager.streams.add(stream);
  } catch {
    // It exists with an older configuration; a real failure is thrown again by the update.
    await manager.streams.update(name, stream);
  }
  await manager.consumers.add(name, {
    durable_name: NOTIFY_DURABLE,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    ack_wait: nanos(ACK_WAIT_MS),
    max_ack_pending: 1,
    max_deliver: MAX_DELIVERIES,
  });
  const consumer = await opts.nats.jetstream().consumers.get(name, NOTIFY_DURABLE);
  const messages = await consumer.consume();
  const done = consumeNotifyEvents(messages, opts.handlers, opts.log).catch((err: unknown) =>
    opts.log.error({ err }, "event consumer stopped"),
  );
  return { stop: () => messages.stop(), done };
}
