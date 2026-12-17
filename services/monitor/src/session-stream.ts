/**
 * The `session.*` events `monitor` follows, kept in JetStream so that a pause or an end is not
 * lost while `monitor` is down. One consumer for all four keeps them in order.
 */
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import {
  ensureStream,
  jetstreamName,
  startDurableConsumer,
  subject,
  UndeliverableMessageError,
  type DeliveryLog,
} from "@my-wife/service-kit";

type NatsConnection = Parameters<typeof ensureStream>[0];

export async function startSessionConsumer(opts: {
  nats: NatsConnection;
  prefix: string;
  handle: (event: EventEnvelope) => Promise<void>;
  log: DeliveryLog;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, handle, log } = opts;
  const stream = jetstreamName("SESSIONS", prefix);
  await ensureStream(nats, { name: stream, subjects: [subject(prefix, "session.*")] });
  await ensureStream(nats, {
    name: jetstreamName("MONITOR_SESSIONS_DEAD", prefix),
    subjects: [subject(prefix, "dead.monitor.>")],
  });
  return startDurableConsumer({
    nats,
    stream,
    durable: "monitor-session",
    filterSubject: subject(prefix, "session.*"),
    deadLetterSubject: subject(prefix, "dead.monitor.session"),
    log,
    handle: async (msg) => handle(readEvent(msg.string())),
  });
}

function readEvent(text: string): EventEnvelope {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UndeliverableMessageError("invalid_json");
  }
  const parsed = parseEvent(json);
  if (!parsed.success) throw new UndeliverableMessageError("invalid_event");
  return parsed.data as EventEnvelope;
}
