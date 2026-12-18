/** The ports of `monitor` as deployed: the bus, identity and schedule. */
import { servicePort } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { ensureStream, jetstreamName, subject } from "@my-wife/service-kit";
import type { MonitorServiceDeps } from "./app";
import {
  createAccountStandingReader,
  createFocusSessionReader,
  createMonitoredBlocksReader,
  createSessionOutcomeReader,
  createSessionFaultsReader,
  createSettingsReader,
} from "./readers";

type NatsConnection = Parameters<typeof ensureStream>[0];

/** Consumed by `rules`; kept in JetStream so that none is lost while `rules` is down. */
const FAULT_EVENTS = ["fault.detected", "reason.given"] as const;

export async function ensureFaultStream(nats: NatsConnection, prefix: string): Promise<void> {
  await ensureStream(nats, {
    name: jetstreamName("FAULTS", prefix),
    subjects: FAULT_EVENTS.map((type) => subject(prefix, type)),
  });
}

export function createProductionDeps(opts: {
  nats: NatsConnection;
  prefix: string;
  env: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  /** The users whose timetable is checked for late starts; blocks are not read without it. */
  listUserIds?: () => Promise<readonly string[]>;
}): MonitorServiceDeps {
  const { nats, prefix, env } = opts;
  const identityUrl = env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
  const scheduleUrl = env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`;
  const rulesUrl = env.RULES_URL ?? `http://localhost:${servicePort("rules")}`;
  const readSettings = createSettingsReader(identityUrl, opts.fetchFn);
  return {
    nats,
    publish: async (event: EventEnvelope) => {
      const to = subject(prefix, event.type);
      const data = JSON.stringify(event);
      // A fault counts as published only once the stream has stored it.
      if ((FAULT_EVENTS as readonly string[]).includes(event.type)) {
        await nats.jetstream().publish(to, data, { msgID: event.id });
      } else {
        nats.publish(to, data);
      }
    },
    readSettings,
    readAccountStanding: createAccountStandingReader(identityUrl, rulesUrl, opts.fetchFn),
    ...(opts.listUserIds
      ? {
          listMonitoredBlocks: createMonitoredBlocksReader({
            scheduleUrl,
            listUserIds: opts.listUserIds,
            readSettings,
            fetchFn: opts.fetchFn,
          }),
        }
      : {}),
    readFocusSession: createFocusSessionReader(
      env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`,
      opts.fetchFn,
    ),
    readSessionOutcome: createSessionOutcomeReader(
      env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`,
      opts.fetchFn,
    ),
    readSessionFaults: createSessionFaultsReader(
      env.RULES_URL ?? `http://localhost:${servicePort("rules")}`,
      opts.fetchFn,
    ),
  };
}
