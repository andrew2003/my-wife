/**
 * The "last alive" heartbeat of the service. At each start the time since the last beat is
 * recorded as an outage and kept, so that the days it covers stay excused.
 */
import type { Outage } from "./outages";

/** Technical tick, not a user rule; it bounds how precisely an outage is known. */
export const HEARTBEAT_MS = 10_000;

export interface UptimeBackend {
  lastAlive(): Promise<Date | undefined>;
  beat(at: Date): Promise<void>;
  addOutage(outage: Outage): Promise<void>;
  outages(): Promise<Outage[]>;
}

export async function startUptime(
  backend: UptimeBackend,
  now: () => Date,
): Promise<{ outages: Outage[]; beat: () => Promise<void> }> {
  const started = now();
  const last = await backend.lastAlive();
  // The outage is recorded before the beat moves on, so a stop in between loses nothing.
  if (last && last < started) await backend.addOutage({ from: last, to: started });
  await backend.beat(started);
  return { outages: await backend.outages(), beat: () => backend.beat(now()) };
}
