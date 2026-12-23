import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createMemoryStore } from "@my-wife/identity";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const CYCLE = "22222222-2222-4222-8222-222222222222";
// 10:00 in Asia/Ho_Chi_Minh, inside the block below and well past the grace period.
const NOW = new Date("2026-11-26T03:00:00.000Z");
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

async function setup(signed: boolean) {
  const store = createMemoryStore();
  for (const [id, state] of [
    ["u1", "active"],
    ["u2", "onboarding"],
  ] as const) {
    await store.insertUser({
      id,
      email: `${id}@example.com`,
      state,
      role: "user",
      locale: "vi",
      lastSeenAt: null,
      activatedEventAt: null,
    });
    // Identity lists an account only while its address is on the allowlist.
    await store.insertAllowlistEntry({
      email: `${id}@example.com`,
      addedBy: "test",
      addedAt: NOW.toISOString(),
    });
  }
  const events: EventEnvelope[] = [];
  runner = await startAll(config, {
    ephemeralPorts: true,
    identity: { store },
    schedule: { now: () => NOW },
    rules: { now: () => NOW },
    monitor: { now: () => NOW },
    onEvent: (e) => void events.push(e),
  });
  for (const id of ["u1", "u2"]) {
    const created = await fetch(`${runner.urls.schedule}/timetable-rows`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": id },
      body: JSON.stringify({
        start: "09:00",
        end: "11:00",
        name: "Deep work",
        type: "task",
        monitored: true,
        repeatDays: DAYS,
      }),
    });
    expect(created.status).toBe(201);
  }
  if (signed) {
    await runner.publish({
      id: "44444444-4444-4444-8444-444444444444",
      type: "cycle.opened",
      userId: "u1",
      occurredAt: NOW.toISOString(),
      schemaVersion: 1,
      payload: { cycleId: CYCLE, sequence: 1, firstDay: "2026-11-23" },
    } as EventEnvelope);
    const sign = await fetch(`${runner.urls.rules}/contracts/sign`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1" },
      body: JSON.stringify({ cycleId: CYCLE }),
    });
    expect(sign.status).toBe(200);
  }
  return { events, faults: () => events.filter((e) => e.type === "fault.detected") };
}

describe("late-start check over the accounts of identity", () => {
  it("creates a late_start fault for a signed active account only", async () => {
    const s = await setup(true);
    await runner!.runLateStartCheck(NOW);
    expect(s.faults()).toHaveLength(1);
    expect(s.faults()[0]?.userId).toBe("u1");
    expect(s.faults()[0]?.payload).toMatchObject({ type: "late_start" });
  });

  it("creates none while the commitment is not signed", async () => {
    const s = await setup(false);
    await runner!.runLateStartCheck(NOW);
    expect(s.faults()).toHaveLength(0);
  });

  it("keeps /internal/users off the gateway's public reach", async () => {
    await setup(false);
    const res = await fetch(`${runner!.urls.identity}/internal/users`, {
      headers: { "x-user-id": "u1" },
    });
    expect(res.status).toBe(403);
  });
});
