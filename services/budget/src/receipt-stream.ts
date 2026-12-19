/**
 * The receipt events `budget` consumes, kept in JetStream so that none is lost while `budget` is
 * down or failing (MW-400). `ingest` publishes them as before; the stream stores them. Every
 * handler books at most once per bank transaction reference, so redelivery is safe.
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
import {
  RECEIPT_FAILED_SUBJECT,
  RECEIPT_SUBJECT,
  RECEIPT_UNKNOWN_SUBJECT,
  TEST_READ_SUBJECT,
} from "./consumer";

export const RECEIPT_EVENT_TYPES = [
  RECEIPT_SUBJECT,
  TEST_READ_SUBJECT,
  RECEIPT_UNKNOWN_SUBJECT,
  RECEIPT_FAILED_SUBJECT,
] as const;
export type ReceiptEventType = (typeof RECEIPT_EVENT_TYPES)[number];

type NatsConnection = Parameters<typeof ensureStream>[0];

export const receiptStream = (prefix: string) => jetstreamName("RECEIPTS", prefix);
export const deadReceiptStream = (prefix: string) => jetstreamName("BUDGET_RECEIPTS_DEAD", prefix);

/** Idempotent. Must have run before `ingest` publishes, or the event is not stored. */
export async function ensureReceiptStreams(nats: NatsConnection, prefix: string): Promise<void> {
  await ensureStream(nats, {
    name: receiptStream(prefix),
    subjects: RECEIPT_EVENT_TYPES.map((type) => subject(prefix, type)),
  });
  await ensureStream(nats, {
    name: deadReceiptStream(prefix),
    subjects: [subject(prefix, "dead.budget.>")],
  });
}

/** Starts one durable consumer per receipt event, so one kind never waits for another. */
export async function startReceiptConsumers(opts: {
  nats: NatsConnection;
  prefix: string;
  handlers: Record<ReceiptEventType, (event: EventEnvelope) => Promise<void>>;
  log: DeliveryLog;
  policy?: RedeliveryPolicy;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, handlers, log, policy } = opts;
  await ensureReceiptStreams(nats, prefix);
  const consumers = await Promise.all(
    RECEIPT_EVENT_TYPES.map((type) =>
      startDurableConsumer({
        nats,
        stream: receiptStream(prefix),
        durable: `budget-${type.replace(".", "-")}`,
        filterSubject: subject(prefix, type),
        deadLetterSubject: subject(prefix, `dead.budget.${type}`),
        policy,
        log,
        handle: async (msg) => {
          await handlers[type](readEvent(msg.string(), type));
        },
      }),
    ),
  );
  return {
    stop: async () => {
      await Promise.all(consumers.map((c) => c.stop()));
    },
  };
}

/** Email-derived data: the payload is validated, and never put into an error or a log. */
function readEvent(text: string, type: ReceiptEventType): EventEnvelope {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UndeliverableMessageError("invalid_json");
  }
  const parsed = parseEvent(json);
  if (!parsed.success) throw new UndeliverableMessageError("invalid_event");
  if (parsed.data.type !== type) throw new UndeliverableMessageError("unexpected_type");
  return parsed.data;
}
