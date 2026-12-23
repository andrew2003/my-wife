import { describe, expect, it } from "vitest";
import type { Outage } from "../src/outages";
import { HEARTBEAT_MS, startUptime, type UptimeBackend } from "../src/uptime";

function fakeBackend(): UptimeBackend {
  let alive: Date | undefined;
  const outages: Outage[] = [];
  return {
    lastAlive: async () => alive,
    beat: async (at) => void (alive = at),
    addOutage: async (o) => void outages.push(o),
    outages: async () => [...outages],
  };
}

describe("service uptime", () => {
  it("records the time between the last heartbeat and each start as an outage", async () => {
    const backend = fakeBackend();
    const clock = { now: new Date("2026-12-21T04:00:00Z") };
    const first = await startUptime(backend, () => clock.now);
    expect(first.outages).toEqual([]);
    // A running service beats on time until it stops at 04:05.
    while (clock.now < new Date("2026-12-21T04:05:00Z")) {
      clock.now = new Date(clock.now.getTime() + HEARTBEAT_MS);
      await first.beat();
    }
    clock.now = new Date("2026-12-21T06:00:00Z");
    const second = await startUptime(backend, () => clock.now);
    const down = { from: new Date("2026-12-21T04:05:00Z"), to: clock.now };
    expect(second.outages).toEqual([down]);
    clock.now = new Date("2026-12-21T08:00:00Z");
    expect((await startUptime(backend, () => clock.now)).outages).toHaveLength(2);
  });
});
