import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp as gateway } from "@my-wife/gateway";
import { SimClock } from "@my-wife/test-kit";
import { mountGapCheckJob, mountSessionJob, startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const MIN = 60_000;
let runner: Runner | undefined;
let front: ReturnType<typeof gateway> | undefined;

afterEach(async () => {
  await front?.close();
  await runner?.stop();
  front = undefined;
  runner = undefined;
});

/** The calls the web app makes, through the gateway, on a simulated clock. */
async function setup() {
  const clock = new SimClock("2026-11-26T03:00:00.000Z");
  const events: EventEnvelope[] = [];
  runner = await startAll(config, {
    ephemeralPorts: true,
    schedule: { now: () => clock.now() },
    monitor: { now: () => clock.now() },
    onEvent: (e) => void events.push(e),
  });
  mountSessionJob(runner, clock, 5_000);
  mountGapCheckJob(runner, clock, 5_000);
  front = gateway(
    config,
    {},
    {
      upstreams: { ...runner.urls },
      fetch: (async (url: string, init?: RequestInit) =>
        url.endsWith("/sessions/verify")
          ? new Response(JSON.stringify({ ok: true, data: { user: { id: "u1" } } }))
          : fetch(url, init)) as typeof fetch,
    },
  );
  const headers = { cookie: "mw_session=s" };
  // As the web posts: a JSON content type only with a body.
  const post = (url: string, payload?: object) =>
    front!.inject({
      method: "POST",
      url,
      headers: payload ? { ...headers, "content-type": "application/json" } : headers,
      payload,
    });
  const task = await post("/api/tasks", {
    title: "Write",
    day: "2026-11-26",
    kind: "desk",
    monitoringProfile: "camera",
  });
  const start = await post("/api/sessions/start", {
    taskId: task.json().data.task.id,
    durationMinutes: 25,
  });
  const sessionId = start.json().data.session.id as string;
  const beat = () =>
    post("/api/monitor/heartbeat", { sessionId, sentAt: clock.now().toISOString(), events: [] });
  const faults = () => events.filter((e) => e.type === "fault.detected");
  return { clock, events, post, sessionId, beat, faults };
}

describe("focus monitoring in the dev runner", () => {
  it("answers every monitoring call of a session started on the web", async () => {
    const s = await setup();
    const sessionId = s.sessionId;
    expect((await s.beat()).statusCode).toBe(200);
    expect((await s.post("/api/monitor/breaks/start", { sessionId })).statusCode).toBe(200);
    expect((await s.post("/api/monitor/breaks/end", { sessionId })).statusCode).toBe(200);
    expect((await s.post(`/api/sessions/${sessionId}/stop`)).statusCode).toBe(200);
    expect((await s.post(`/api/monitor/sessions/${sessionId}/end`)).statusCode).toBe(200);
  });

  it("raises no fault during a schedule pause, and none after stopping while paused", async () => {
    const s = await setup();
    await s.beat();
    expect((await s.post(`/api/sessions/${s.sessionId}/pause`)).statusCode).toBe(200);
    await s.clock.advanceBy(4 * MIN);
    expect((await s.post(`/api/sessions/${s.sessionId}/stop`)).statusCode).toBe(200);
    await s.clock.advanceBy(60 * MIN);
    expect(s.faults()).toEqual([]);
    expect(s.events.map((e) => e.type)).toContain("monitor.session_ended");
  });

  it("raises no fault after the work time ran out", async () => {
    const s = await setup();
    for (let i = 0; i < 25 * 6; i++) {
      await s.beat();
      await s.clock.advanceBy(10_000);
    }
    await s.clock.advanceBy(60 * MIN);
    expect(s.faults()).toEqual([]);
  });
});
