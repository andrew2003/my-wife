import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp, type FocusSessionStatus } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-11-26T03:00:00.000Z");
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const at = (sec: number) => new Date(T0 + sec * 1000);

/** A focus session whose device reported once at 10 s and then fell silent. */
async function silentSession() {
  let now = at(0);
  const events: EventEnvelope[] = [];
  const schedule: { status: FocusSessionStatus | Error } = { status: "running" };
  const app = await createApp(config, {
    now: () => now,
    publish: (e) => void events.push(e),
    readFocusSession: async () => {
      if (schedule.status instanceof Error) throw schedule.status;
      return schedule.status;
    },
  });
  await app.onScheduleSession({
    id: "e1",
    type: "session.started",
    occurredAt: now.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: {
      sessionId: "s1",
      taskId: "t1",
      startedAt: now.toISOString(),
      monitoringProfile: "camera",
    },
  } as EventEnvelope);
  now = at(10);
  const beat = () =>
    app.inject({
      method: "POST",
      url: "/heartbeat",
      headers: { "x-user-id": "u1" },
      payload: { sessionId: "s1", sentAt: now.toISOString(), events: [] },
    });
  await beat();
  const faults = () => events.filter((e) => e.type === "fault.detected");
  return { app, events, schedule, beat, faults };
}

describe("a missing heartbeat of a focus session is confirmed with schedule", () => {
  it("is a fault while schedule says the session runs", async () => {
    const s = await silentSession();
    await s.app.runGapCheck(at(10 + GAP));
    expect(s.faults()).toHaveLength(1);
  });

  it("is no fault when schedule lost the session in a restart, and ends monitoring", async () => {
    const s = await silentSession();
    s.schedule.status = "over";
    await s.app.runGapCheck(at(10 + GAP));
    expect(s.faults()).toEqual([]);
    expect(s.events.map((e) => e.type)).toContain("monitor.session_ended");
    expect((await s.beat()).statusCode).toBe(409);
  });

  it("is no fault while the session is paused, and counts from the last paused check", async () => {
    const s = await silentSession();
    s.schedule.status = "paused";
    await s.app.runGapCheck(at(600));
    s.schedule.status = "running";
    await s.app.runGapCheck(at(600 + GAP - 1));
    expect(s.faults()).toEqual([]);
    await s.app.runGapCheck(at(600 + GAP));
    expect(s.faults()).toHaveLength(1);
  });

  it("is no fault while schedule cannot be asked; the next run asks again", async () => {
    const s = await silentSession();
    s.schedule.status = new Error("down");
    const run = await s.app.runGapCheck(at(10 + GAP));
    expect(run.failed).toEqual(["s1"]);
    expect(s.faults()).toEqual([]);
    s.schedule.status = "over";
    await s.app.runGapCheck(at(600));
    expect(s.faults()).toEqual([]);
  });

  it("raises nothing after a monitor restart, which forgets the session", async () => {
    const restarted = await createApp(config, { readFocusSession: async () => "running" });
    const res = await restarted.runGapCheck(at(3600));
    expect(res).toEqual({ tickets: [], failed: [] });
  });
});
