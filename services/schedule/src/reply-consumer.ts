/** `notify.reply_received` of the deployed service: the check-in buttons (spec 22 section 6). */
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";
import { SCHEDULE_QUEUE_GROUP, type SubscribeLike } from "./onboarding-consumer";

const REPLY_RECEIVED_SUBJECT = "notify.reply_received";
/** A lost tap would cost the user a fault, so a failed one is tried again. */
export const REPLY_RETRY_DELAYS_MS = [500, 2_000, 8_000] as const;

export async function runReplyConsumer(opts: {
  nats: SubscribeLike;
  prefix: string;
  handler: (event: EventEnvelope) => Promise<void>;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
  /** Test seam for the waits. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sub = opts.nats.subscribe(subject(opts.prefix, REPLY_RECEIVED_SUBJECT), {
    queue: SCHEDULE_QUEUE_GROUP,
  });
  const handle = async (event: EventEnvelope) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await opts.handler(event);
      } catch (err) {
        opts.log.error({ err, type: REPLY_RECEIVED_SUBJECT, attempt }, "event handler failed");
        const delay = REPLY_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return;
        await sleep(delay);
      }
    }
  };
  for await (const msg of sub) {
    try {
      const parsed = parseEvent(JSON.parse(msg.string()));
      if (!parsed.success || parsed.data.type !== REPLY_RECEIVED_SUBJECT) {
        opts.log.warn({ type: REPLY_RECEIVED_SUBJECT }, "dropped invalid event");
        continue;
      }
      // Not awaited: one user's retries must not delay the taps of others.
      void handle(parsed.data);
    } catch (err) {
      opts.log.error({ err, type: REPLY_RECEIVED_SUBJECT }, "event handler failed");
    }
  }
}
