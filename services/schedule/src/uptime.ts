/**
 * The "last alive" heartbeat of the service. The time since the last beat at a start, and a gap
 * in a running process (a suspended host), are recorded as outages and kept, so that the days
 * they cover stay excused.
 */
import type { Outage } from "./outages";

/** Technical tick, not a user rule; it bounds how precisely an outage is known. */
export const HEARTBEAT_MS = 10_000;

/** Technical: a running process not seen for longer than this did not run (three missed beats). */
export const STALL_MS = 3 * HEARTBEAT_MS;

export interface UptimeBackend {
  lastAlive(): Promise<Date | undefined>;
  beat(at: Date): Promise<void>;
  addOutage(outage: Outage): Promise<void>;
  outages(): Promise<Outage[]>;
}

export interface Uptime {
  /** Grows while the process runs; readers keep this array, not a copy. */
  outages: Outage[];
  /**
   * Records a stall as an outage. Call it before judging a missing action: after a resume a job
   * or a request can run before the next beat.
   */
  observe: () => void;
  beat: () => Promise<void>;
}

export async function startUptime(backend: UptimeBackend, now: () => Date): Promise<Uptime> {
  const started = now();
  const last = await backend.lastAlive();
  // The outage is recorded before the beat moves on, so a stop in between loses nothing.
  if (last && last < started) await backend.addOutage({ from: last, to: started });
  await backend.beat(started);
  const outages = await backend.outages();
  const unsaved = new Set<Outage>();
  let seen = started;
  const observe = () => {
    const at = now();
    if (at.getTime() - seen.getTime() > STALL_MS) {
      const stall = { from: seen, to: at };
      outages.push(stall);
      unsaved.add(stall);
    }
    seen = at;
  };
  const beat = async () => {
    observe();
    const at = seen;
    // As at the start: the heartbeat does not move past a stall that is not stored.
    for (const stall of unsaved) {
      await backend.addOutage(stall);
      unsaved.delete(stall);
    }
    await backend.beat(at);
  };
  return { outages, observe, beat };
}
