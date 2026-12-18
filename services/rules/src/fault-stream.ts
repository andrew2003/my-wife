/**
 * The fault events `monitor` publishes, kept in JetStream so that none is lost while `rules` is
 * down. One consumer for both, so a fault is read before its reason.
 */
import type { FastifyInstance } from "fastify";
import {
  ensureStream,
  jetstreamName,
  startDurableConsumer,
  subject,
  UndeliverableMessageError,
  type DeliveryLog,
} from "@my-wife/service-kit";

type NatsConnection = Parameters<typeof ensureStream>[0];

const FAULTS_STREAM = "FAULTS";
const DURABLE = "rules-fault";

/**
 * Whether the consumer has taken every message stored up to `upTo`: either nothing is left, or
 * the oldest message not yet acknowledged was stored later. A message being redelivered still
 * counts as waiting. Throws when the bus cannot answer.
 */
export function createReasonDrainCheck(
  nats: NatsConnection,
  prefix: string,
): (upTo: Date) => Promise<boolean> {
  const stream = jetstreamName(FAULTS_STREAM, prefix);
  return async (upTo) => {
    const jsm = await nats.jetstreamManager();
    const info = await jsm.consumers.info(stream, DURABLE);
    if (info.num_pending === 0 && info.num_ack_pending === 0) return true;
    const oldest = await jsm.streams.getMessage(stream, { seq: info.ack_floor.stream_seq + 1 });
    return oldest.time.getTime() > upTo.getTime();
  };
}

export async function startFaultConsumer(opts: {
  nats: NatsConnection;
  prefix: string;
  app: FastifyInstance;
  log: DeliveryLog;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, app, log } = opts;
  const stream = jetstreamName(FAULTS_STREAM, prefix);
  const routes: Record<string, string> = {
    [subject(prefix, "fault.detected")]: "/events/fault-detected",
    [subject(prefix, "reason.given")]: "/events/reason-given",
  };
  await ensureStream(nats, { name: stream, subjects: Object.keys(routes) });
  await ensureStream(nats, {
    name: jetstreamName("RULES_FAULTS_DEAD", prefix),
    subjects: [subject(prefix, "dead.rules.>")],
  });
  return startDurableConsumer({
    nats,
    stream,
    durable: DURABLE,
    // Both subjects of the stream.
    filterSubject: ">",
    deadLetterSubject: subject(prefix, "dead.rules.fault"),
    log,
    handle: async (msg) => {
      const res = await app.inject({
        method: "POST",
        url: routes[msg.subject]!,
        headers: { "content-type": "application/json" },
        payload: msg.string(),
      });
      if (res.statusCode === 400) throw new UndeliverableMessageError("invalid_event");
      if (res.statusCode >= 300) throw new Error(`rules answered ${res.statusCode}`);
    },
  });
}
