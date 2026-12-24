/**
 * The events `rules` consumes besides the fault events, kept in JetStream so that none is lost
 * while `rules` is down: incidents (waivers), week closes (penalty and reward), overspend and
 * withdrawal detections, signed contracts, opened cycles, parsed receipts and special-mode periods. Each event goes to
 * the same internal route a test or the dev runner calls, so one code path serves all of them.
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

export const RULES_EVENTS_STREAM = "RULES_EVENTS";
/** Owned by `budget` (see its receipt-stream.ts); `rules` adds a consumer and never changes it. */
export const RECEIPTS_STREAM = "RECEIPTS";
const RECEIPT_SUBJECTS = ["receipt.parsed", "receipt.test_read", "receipt.unknown"] as const;

/** Event type to the internal routes that handle it, in order. */
export const EVENT_ROUTES: Record<string, readonly string[]> = {
  "incident.declared": ["/events/incident"],
  "incident.ended": ["/events/incident"],
  "incident.cancelled": ["/events/incident"],
  "week.closed": ["/events/week-closed", "/events/week-closed-reward"],
  "overspend.detected": ["/events/overspend-detected"],
  "penalty_savings.withdrawal_detected": ["/events/penalty-savings-withdrawal"],
  "contract.signed": ["/events/contract-signed"],
  "cycle.opened": ["/events/cycle-opened"],
  "cycle.closed": ["/events/cycle-closed"],
  "receipt.parsed": ["/events/receipt-parsed"],
  "routine.late_detected": ["/events/routine-late"],
  "routine.late_withdrawn": ["/events/routine-withdrawn"],
  "special_mode.started": ["/events/special-mode"],
};

/**
 * One durable consumer per kind of event (all incident events share one, so an `ended` never
 * overtakes its `declared`), so a slow kind never holds another back. Entries with the same
 * durable are one consumer: a routine report and its withdrawal are read in order. `filter` is the part of
 * the subject after the prefix.
 */
export const CONSUMER_GROUPS = [
  { durable: "rules-incident", filter: "incident.*" },
  { durable: "rules-week", filter: "week.closed" },
  { durable: "rules-overspend", filter: "overspend.detected" },
  { durable: "rules-withdrawal", filter: "penalty_savings.withdrawal_detected" },
  { durable: "rules-contract", filter: "contract.signed" },
  { durable: "rules-cycle", filter: "cycle.opened" },
  { durable: "rules-cycle-closed", filter: "cycle.closed" },
  { durable: "rules-routine", filter: "routine.late_detected" },
  { durable: "rules-routine", filter: "routine.late_withdrawn" },
  { durable: "rules-special-mode", filter: "special_mode.started" },
] as const;

/** The consumer of incident events, which a fault must wait for before it is finalised. */
export const incidentDrainTarget = (prefix: string) => ({
  stream: jetstreamName(RULES_EVENTS_STREAM, prefix),
  durable: "rules-incident",
});

/** The consumer of routine faults: no week or fault is settled while one is still queued. */
export const routineDrainTarget = (prefix: string) => ({
  stream: jetstreamName(RULES_EVENTS_STREAM, prefix),
  durable: "rules-routine",
});

/** The consumer of special-mode periods: no week or fault is settled while one is still queued. */
export const specialModeDrainTarget = (prefix: string) => ({
  stream: jetstreamName(RULES_EVENTS_STREAM, prefix),
  durable: "rules-special-mode",
});

/**
 * Posts the event to each route; an event the route refuses as invalid, or for a cycle budget does
 * not know, is set aside at once. Any other failure is retried.
 */
export async function deliverToRoutes(
  app: Pick<FastifyInstance, "inject">,
  routes: readonly string[],
  body: string,
): Promise<void> {
  for (const url of routes) {
    const res = await app.inject({
      method: "POST",
      url,
      headers: { "content-type": "application/json" },
      payload: body,
    });
    if (res.statusCode === 400) {
      const code = (res.json() as { error?: { code?: string } } | null)?.error?.code;
      // The only other reason with its own name: the penalty's cycle does not exist (ADR 0090).
      throw new UndeliverableMessageError(
        code === "rules.cycle_not_found" ? "cycle_not_found" : "invalid_event",
      );
    }
    if (res.statusCode >= 300) throw new Error(`rules answered ${res.statusCode}`);
  }
}

/**
 * Idempotent. Must have run before a publisher sends an event `rules` consumes, or JetStream does
 * not store it; the compose one-shot (`create-streams.ts`) runs it before any publisher starts.
 */
export async function ensureRulesStreams(nats: NatsConnection, prefix: string): Promise<void> {
  await ensureStream(nats, {
    name: jetstreamName(RULES_EVENTS_STREAM, prefix),
    subjects: CONSUMER_GROUPS.map((g) => subject(prefix, g.filter)),
  });
  await ensureStream(nats, {
    name: jetstreamName(RECEIPTS_STREAM, prefix),
    subjects: RECEIPT_SUBJECTS.map((t) => subject(prefix, t)),
  });
  await ensureStream(nats, {
    name: jetstreamName("RULES_EVENTS_DEAD", prefix),
    subjects: [subject(prefix, "dead.rules-events.>")],
  });
}

export async function startRulesEventConsumers(opts: {
  nats: NatsConnection;
  prefix: string;
  app: Pick<FastifyInstance, "inject">;
  log: DeliveryLog;
}): Promise<{ stop: () => Promise<void> }> {
  const { nats, prefix, app, log } = opts;
  const stream = jetstreamName(RULES_EVENTS_STREAM, prefix);
  const receipts = jetstreamName(RECEIPTS_STREAM, prefix);
  await ensureRulesStreams(nats, prefix);

  const handle = async (msg: { subject: string; string(): string }) => {
    const type = msg.subject.slice(prefix.length + 1);
    const routes = EVENT_ROUTES[type];
    if (!routes) throw new UndeliverableMessageError("unexpected_type");
    await deliverToRoutes(app, routes, msg.string());
  };
  const filters = new Map<string, string[]>();
  for (const { durable, filter } of CONSUMER_GROUPS) {
    filters.set(durable, [...(filters.get(durable) ?? []), subject(prefix, filter)]);
  }
  const consumers = await Promise.all([
    ...[...filters].map(([durable, subjects]) =>
      startDurableConsumer({
        nats,
        stream,
        durable,
        filterSubject: subjects.length === 1 ? subjects[0]! : subjects,
        deadLetterSubject: subject(prefix, `dead.rules-events.${durable}`),
        log,
        handle,
      }),
    ),
    startDurableConsumer({
      nats,
      stream: receipts,
      durable: "rules-receipt",
      filterSubject: subject(prefix, "receipt.parsed"),
      deadLetterSubject: subject(prefix, "dead.rules-events.receipt"),
      log,
      handle,
    }),
  ]);
  return { stop: async () => void (await Promise.all(consumers.map((c) => c.stop()))) };
}
