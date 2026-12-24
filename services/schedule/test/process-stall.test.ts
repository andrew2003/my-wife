/** A process that stalls and resumes without a restart (spec 21 section 5). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import type { Outage } from "../src/outages";
import { HEARTBEAT_MS, startUptime, type UptimeBackend } from "../src/uptime";

function fakeBackend() {
  const outages: Outage[] = [];
  const state = { alive: undefined as Date | undefined, failing: false };
  const backend: UptimeBackend = {
    lastAlive: async () => state.alive,
    beat: async (at) => void (state.alive = at),
    addOutage: async (o) => {
      if (state.failing) throw new Error("database down");
      outages.push(o);
    },
    outages: async () => [...outages],
  };
  return { backend, outages, state };
}

const at = (time: string) => new Date(`2026-12-21T${time}Z`);

async function started(time: string) {
  const db = fakeBackend();
  const clock = { now: at(time) };
  const uptime = await startUptime(db.backend, () => clock.now);
  /** The process runs normally up to `to`, beating on time. */
  const runTo = async (to: Date) => {
    while (clock.now < to) {
      clock.now = new Date(Math.min(to.getTime(), clock.now.getTime() + HEARTBEAT_MS));
      await uptime.beat();
    }
  };
  return { db, clock, uptime, runTo };
}

describe("a stall of the running process", () => {
  it("is recorded as an outage by the next beat", async () => {
    const w = await started("04:00:00");
    w.clock.now = at("07:00:00");
    await w.uptime.beat();
    const stall = { from: at("04:00:00"), to: at("07:00:00") };
    expect(w.uptime.outages).toEqual([stall]);
    expect(w.db.outages).toEqual([stall]);
    expect(w.db.state.alive).toEqual(at("07:00:00"));
  });

  it.each([
    ["beats on time", 1],
    ["a beat delayed by a busy process", 2],
  ])("is not seen for %s", async (_name, beats) => {
    const w = await started("04:00:00");
    for (let i = 1; i <= 30; i++) {
      w.clock.now = new Date(at("04:00:00").getTime() + i * beats * HEARTBEAT_MS);
      await w.uptime.beat();
    }
    expect(w.uptime.outages).toEqual([]);
  });

  it("is seen before the next beat and stored by it", async () => {
    const w = await started("04:00:00");
    w.clock.now = at("07:00:00");
    w.uptime.observe();
    expect(w.uptime.outages).toEqual([{ from: at("04:00:00"), to: at("07:00:00") }]);
    await w.uptime.beat();
    expect(w.db.outages).toEqual(w.uptime.outages);
  });

  it("is stored again until it is saved, and the heartbeat does not move past it", async () => {
    const w = await started("04:00:00");
    w.db.state.failing = true;
    w.clock.now = at("07:00:00");
    await expect(w.uptime.beat()).rejects.toThrow();
    expect(w.db.state.alive).toEqual(at("04:00:00"));
    w.db.state.failing = false;
    w.clock.now = at("07:00:10");
    await w.uptime.beat();
    expect(w.db.outages).toEqual([{ from: at("04:00:00"), to: at("07:00:00") }]);
    expect(w.uptime.outages).toHaveLength(1);
  });
});

/** The service at Monday 11:00 local, lunch committed: window 11:30-13:30, grace 10 minutes. */
async function service() {
  const w = await started("04:00:00");
  const events: EventEnvelope[] = [];
  const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
    now: () => w.clock.now,
    outages: w.uptime.outages,
    observeStall: w.uptime.observe,
    checkinsHeldSince: new Date(0),
    readSettings: async () => ({
      "routine.meals.level": "commit",
      "routine.wake_grace_minutes": 10,
    }),
    publish: (e: EventEnvelope) => void events.push(e),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: { "x-user-id": "u1" },
    payload: { firstDay: "2026-12-21" },
  });
  const job = () => app.runRoutineJob(w.clock.now);
  /** Lunch faults only; the other meals are outside their windows. */
  const faults = () => events.filter((e) => e.type === "routine.late_detected").length;
  return { ...w, app, job, faults };
}

describe("a check-in window the process stalled through", () => {
  it.each([
    ["on time, no check-in", "06:42:00", 1],
    ["the job ran a few minutes late", "06:45:00", 1],
  ])("still raises the fault: %s", async (_name, time, faults) => {
    const w = await service();
    await w.job();
    await w.runTo(at(time));
    await w.job();
    expect(w.faults()).toBe(faults);
  });

  it.each([
    ["stalled over the whole window", "04:00:00", "07:00:00"],
    ["stalled over the deadline", "06:35:00", "06:50:00"],
  ])("raises nothing when the job runs first: %s", async (_name, from, to) => {
    const w = await service();
    await w.job();
    await w.runTo(at(from));
    w.clock.now = at(to);
    await w.job();
    expect(w.faults()).toBe(0);
    await w.uptime.beat();
    await w.job();
    expect(w.faults()).toBe(0);
  });

  it("raises nothing for a check-in that arrives right after the stall", async () => {
    const w = await service();
    await w.job();
    w.clock.now = at("07:00:00");
    const res = await w.app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: { "x-user-id": "u1" },
      payload: { routineId: "lunch" },
    });
    expect(res.statusCode).toBe(200);
    await w.job();
    expect(w.faults()).toBe(0);
  });
});
