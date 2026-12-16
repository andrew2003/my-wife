import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";

export const ANOMALY_RESOLVED_SUBJECT = "anomaly.resolved";
/** Replicas of notify share one queue group so each event is handled once. */
export const NOTIFY_QUEUE_GROUP = "notify";

/** The slice of a NATS connection the consumer needs; core NATS, not JetStream. */
export interface SubscribeLike {
  subscribe(subject: string, opts: { queue: string }): AsyncIterable<{ string(): string }>;
}

/**
 * Consumes `anomaly.resolved` under the subject prefix. Invalid or unexpected messages are
 * dropped and a handler failure is logged, never fatal. Resolves when the subscription ends.
 */
export async function runAnomalyResolvedConsumer(opts: {
  nats: SubscribeLike;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
}): Promise<void> {
  const sub = opts.nats.subscribe(subject(opts.prefix, ANOMALY_RESOLVED_SUBJECT), {
    queue: NOTIFY_QUEUE_GROUP,
  });
  for await (const msg of sub) {
    try {
      const parsed = parseEvent(JSON.parse(msg.string()));
      if (!parsed.success || parsed.data.type !== ANOMALY_RESOLVED_SUBJECT) {
        opts.log.warn({}, "dropped invalid event");
        continue;
      }
      await opts.handler(parsed.data);
    } catch (err) {
      opts.log.error({ err }, "event handler failed");
    }
  }
}
