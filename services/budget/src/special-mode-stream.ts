/**
 * The durable consumer of special-mode periods (MW-644). `special_mode.started` is stored in a
 * stream `rules` owns (its event-streams.ts, created by the compose one-shot before any publisher
 * starts); `budget` adds its own consumer and never changes the stream. It reads from the oldest
 * stored event, so periods declared before this consumer existed are learned too.
 */
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import {
  jetstreamName,
  startDurableConsumer,
  subject,
  UndeliverableMessageError,
  type DeliveryLog,
} from "@my-wife/service-kit";

type NatsConnection = Parameters<typeof startDurableConsumer>[0]["nats"];

export const SPECIAL_MODE_SUBJECT = "special_mode.started";

export function startSpecialModeConsumer(opts: {
  nats: NatsConnection;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: DeliveryLog;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, handler, log } = opts;
  return startDurableConsumer({
    nats,
    stream: jetstreamName("RULES_EVENTS", prefix),
    durable: "budget-special-mode",
    filterSubject: subject(prefix, SPECIAL_MODE_SUBJECT),
    // Kept by budget's dead-letter stream, created with the receipt streams.
    deadLetterSubject: subject(prefix, `dead.budget.${SPECIAL_MODE_SUBJECT}`),
    log,
    handle: async (msg) => {
      let json: unknown;
      try {
        json = JSON.parse(msg.string());
      } catch {
        throw new UndeliverableMessageError("invalid_json");
      }
      const parsed = parseEvent(json);
      if (!parsed.success || parsed.data.type !== SPECIAL_MODE_SUBJECT) {
        throw new UndeliverableMessageError("invalid_event");
      }
      await handler(parsed.data);
    },
  });
}
