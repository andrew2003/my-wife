/** The ports of `monitor` as deployed: the bus, identity, schedule, rules and notify. */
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
  createSupervisionLevelWriter,
  createUserIdsReader,
} from "./readers";
import { createUrgentSender } from "./urgent-sender";

type NatsConnection = Parameters<typeof ensureStream>[0];

/** Consumed by `rules`; kept in JetStream so that none is lost while `rules` is down. */
const FAULT_EVENTS = [
  "fault.detected",
  "fault.signal_ended",
  "reason.given",
  "urgent.sent",
] as const;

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
  /** The users whose timetable is checked for late starts; defaults to identity's list. */
  listUserIds?: () => Promise<readonly string[]>;
}): MonitorServiceDeps {
  const { nats, prefix, env } = opts;
  const identityUrl = env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
  const scheduleUrl = env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`;
  const rulesUrl = env.RULES_URL ?? `http://localhost:${servicePort("rules")}`;
  const notifyUrl = env.NOTIFY_URL ?? `http://localhost:${servicePort("notify")}`;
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
    saveSupervisionLevel: createSupervisionLevelWriter(identityUrl, opts.fetchFn),
    sendUrgent: createUrgentSender(notifyUrl, opts.fetchFn),
    readAccountStanding: createAccountStandingReader(identityUrl, rulesUrl, opts.fetchFn),
    listMonitoredBlocks: createMonitoredBlocksReader({
      scheduleUrl,
      listUserIds: opts.listUserIds ?? createUserIdsReader(identityUrl, opts.fetchFn),
      readSettings,
      fetchFn: opts.fetchFn,
    }),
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
