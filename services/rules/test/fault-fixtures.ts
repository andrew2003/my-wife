import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import type { FaultStore } from "../src/fault";

export const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
export const T0 = new Date("2026-11-26T03:00:00.000Z");
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();

export const detected = (userId: string, signalRef: string, at = 0): EventEnvelope =>
  ({
    id: `detected-${signalRef}`,
    type: "fault.detected",
    userId,
    occurredAt: iso(at),
    schemaVersion: 1,
    payload: {
      signalRef,
      type: "camera_off",
      occurredAt: iso(at),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
    },
  }) as EventEnvelope;

export const given = (userId: string, signalRef: string, at = MIN): EventEnvelope =>
  ({
    id: `given-${signalRef}`,
    type: "reason.given",
    userId,
    occurredAt: iso(at),
    schemaVersion: 1,
    payload: { ticketId: `ticket-${signalRef}`, signalRef, kind: "restroom", givenAt: iso(at) },
  }) as EventEnvelope;

/**
 * A database-backed test file shares its database with the others, and the periodic jobs sweep
 * every user. This limits them to the users of one run, whose ids end with `run`, so that no
 * file closes a fault another file is still asserting on.
 */
export const ownUsersOnly = (store: FaultStore, run: string): FaultStore => ({
  ...store,
  listUserIds: async () => (await store.listUserIds()).filter((id) => id.endsWith(run)),
});
