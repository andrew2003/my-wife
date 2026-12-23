/**
 * The fault events `monitor` publishes (with the delivery of their urgent message), kept in JetStream so that none is lost while `rules` is
 * down. One consumer for all, so a fault is read before its reason and its signal end.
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

/** A durable consumer whose backlog a computation must not run ahead of. */
export type WatchedConsumer = { stream: string; durable: string };

/**
 * Whether every watched consumer has taken every message stored up to `upTo`: either nothing is
 * left, or the oldest message not yet acknowledged was stored later. A message being redelivered
 * still counts as waiting. Throws when the bus cannot answer.
 */
export function createDrainCheck(
  nats: NatsConnection,
  watched: readonly WatchedConsumer[],
): (upTo: Date) => Promise<boolean> {
  return async (upTo) => {
    const jsm = await nats.jetstreamManager();
    for (const { stream, durable } of watched) {
      const info = await jsm.consumers.info(stream, durable);
      if (info.num_pending === 0 && info.num_ack_pending === 0) continue;
      const oldest = await jsm.streams.getMessage(stream, { seq: info.ack_floor.stream_seq + 1 });
      if (oldest.time.getTime() <= upTo.getTime()) return false;
    }
    return true;
  };
}

/** The fault events (and their reasons) alone. */
export function createReasonDrainCheck(
  nats: NatsConnection,
  prefix: string,
): (upTo: Date) => Promise<boolean> {
  return createDrainCheck(nats, [
    { stream: jetstreamName(FAULTS_STREAM, prefix), durable: DURABLE },
  ]);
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
    [subject(prefix, "fault.signal_ended")]: "/events/fault-signal-ended",
    [subject(prefix, "reason.given")]: "/events/reason-given",
    [subject(prefix, "urgent.sent")]: "/events/urgent-sent",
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
    // Every subject of the stream.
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
