/**
 * `onboarding.step_completed` of the deployed service. A lost event would leave the starter
 * timetable empty for good, so it is kept in JetStream until it is handled (#1397).
 */
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import {
  ensureStream,
  jetstreamName,
  startDurableConsumer,
  subject,
  UndeliverableMessageError,
  type DeliveryLog,
  type RedeliveryPolicy,
} from "@my-wife/service-kit";
import { ensureDeadLetterStream } from "./dead-letters";

type NatsConnection = Parameters<typeof ensureStream>[0];

export const ONBOARDING_SUBJECT = "onboarding.step_completed";
const DURABLE = "schedule-onboarding";
/** Replicas of schedule share one queue group so each event is handled once. */
export const SCHEDULE_QUEUE_GROUP = "schedule";

/** The slice of a NATS connection a core NATS consumer needs. */
export interface SubscribeLike {
  subscribe(subject: string, opts: { queue: string }): AsyncIterable<{ string(): string }>;
}

/** The handler must be safe to call again: a failed event is delivered again. */
export async function startOnboardingConsumer(opts: {
  nats: NatsConnection;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: DeliveryLog;
  policy?: RedeliveryPolicy;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, handler, log, policy } = opts;
  const stream = jetstreamName("ONBOARDING_STEPS", prefix);
  const filterSubject = subject(prefix, ONBOARDING_SUBJECT);
  await ensureStream(nats, { name: stream, subjects: [filterSubject] });
  await ensureDeadLetterStream(nats, prefix);
  return startDurableConsumer({
    nats,
    stream,
    durable: DURABLE,
    filterSubject,
    deadLetterSubject: subject(prefix, "dead.schedule.onboarding"),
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
      if (!parsed.success || parsed.data.type !== ONBOARDING_SUBJECT) {
        throw new UndeliverableMessageError("invalid_event");
      }
      await handler(parsed.data);
    },
  });
}
