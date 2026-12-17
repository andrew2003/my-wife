import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";

export const ONBOARDING_SUBJECT = "onboarding.step_completed";
/** Replicas of schedule share one queue group so each event is handled once. */
export const SCHEDULE_QUEUE_GROUP = "schedule";

/** The slice of a NATS connection the consumer needs; core NATS, not JetStream. */
export interface SubscribeLike {
  subscribe(subject: string, opts: { queue: string }): AsyncIterable<{ string(): string }>;
}

/**
 * Consumes `onboarding.step_completed`. Invalid messages are dropped and a handler failure is
 * logged, never fatal. Resolves when the subscription ends.
 */
export async function runOnboardingConsumer(opts: {
  nats: SubscribeLike;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
}): Promise<void> {
  const sub = opts.nats.subscribe(subject(opts.prefix, ONBOARDING_SUBJECT), {
    queue: SCHEDULE_QUEUE_GROUP,
  });
  for await (const msg of sub) {
    try {
      const parsed = parseEvent(JSON.parse(msg.string()));
      if (!parsed.success || parsed.data.type !== ONBOARDING_SUBJECT) {
        opts.log.warn({ type: ONBOARDING_SUBJECT }, "dropped invalid event");
        continue;
      }
      await opts.handler(parsed.data);
    } catch (err) {
      opts.log.error({ err, type: ONBOARDING_SUBJECT }, "event handler failed");
    }
  }
}
