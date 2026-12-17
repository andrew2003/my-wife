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

export async function startFaultConsumer(opts: {
  nats: NatsConnection;
  prefix: string;
  app: FastifyInstance;
  log: DeliveryLog;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, app, log } = opts;
  const stream = jetstreamName("FAULTS", prefix);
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
    durable: "rules-fault",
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
