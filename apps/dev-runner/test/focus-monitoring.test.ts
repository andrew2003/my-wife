import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp as gateway } from "@my-wife/gateway";
import { SimClock } from "@my-wife/test-kit";
import {
  mountGapCheckJob,
  mountMonitorJobs,
  mountSessionJob,
  startAll,
  type Runner,
} from "../src/runner";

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
  const taskId = task.json().data.task.id as string;
  const start = await post("/api/sessions/start", {
    taskId,
    durationMinutes: 25,
  });
  const sessionId = start.json().data.session.id as string;
  const beat = () =>
    post("/api/monitor/heartbeat", { sessionId, sentAt: clock.now().toISOString(), events: [] });
  const faults = () => events.filter((e) => e.type === "fault.detected");
  // monitor's end route is for services only, so it is called on monitor's own port.
  const end = (id: string) =>
    fetch(`${runner!.urls.monitor}/sessions/${id}/end`, {
      method: "POST",
      headers: { "x-user-id": "u1" },
    });
  return { clock, events, post, taskId, sessionId, beat, faults, end };
}

describe("focus monitoring in the dev runner", () => {
  it("answers every monitoring call of a session started on the web", async () => {
    const s = await setup();
    const sessionId = s.sessionId;
    expect((await s.beat()).statusCode).toBe(200);
    expect((await s.post("/api/monitor/breaks/start", { sessionId })).statusCode).toBe(200);
    expect((await s.post("/api/monitor/breaks/end", { sessionId })).statusCode).toBe(200);
    expect((await s.post(`/api/sessions/${sessionId}/stop`)).statusCode).toBe(200);
    expect((await s.post(`/api/monitor/sessions/${sessionId}/end`)).statusCode).toBe(404);
    expect((await s.end(sessionId)).status).toBe(200);
  });

  // A bare stop on an open task is not "finished early" (#1813).
  it.each([
    ["finished early", "finish-early", undefined, "finished_early"],
    ["stopped with a reason", "stop", { reason: "interruption" }, "stopped_with_reason"],
    ["stopped with no reason", "stop", undefined, "session_ended"],
  ])("returns the end entry of a session %s", async (_name, action, body, kind) => {
    const s = await setup();
    await s.beat();
    await s.clock.advanceBy(4 * MIN);
    const url =
      action === "stop"
        ? `/api/sessions/${s.sessionId}/stop`
        : `/api/tasks/${s.taskId}/finish-early`;
    expect((await s.post(url, body)).statusCode).toBe(200);
    expect((await s.end(s.sessionId)).status).toBe(200);
    const res = await fetch(`${runner!.urls.monitor}/sessions/${s.sessionId}/summary`, {
      headers: { "x-user-id": "u1" },
    });
    const log = (await res.json()).data.log as { kind: string }[];
    expect(log.at(-1)?.kind).toBe(kind);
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

  it("applies the user's settings to a fault that reaches rules", async () => {
    const s = await setup();
    const gap = 120;
    const saved = await fetch(`${runner!.urls.identity}/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-user-id": "u1" },
      body: JSON.stringify({ key: "monitor.heartbeat_missing_seconds", value: gap }),
    });
    expect(saved.status).toBe(200);
    await s.beat();
    await s.clock.advanceBy((gap - 5) * 1000);
    expect(s.faults()).toEqual([]);
    await s.clock.advanceBy(10_000);
    expect(s.faults()).toHaveLength(1);
    const listed = await fetch(`${runner!.urls.rules}/faults`, { headers: { "x-user-id": "u1" } });
    expect(JSON.stringify(await listed.json())).toContain(s.sessionId);
  });

  it("runs the late-start and urgent jobs as time passes", async () => {
    const s = await setup();
    mountMonitorJobs(runner!, s.clock, 5_000);
    await s.beat();
    await s.clock.advanceBy(2 * MIN);
    expect(s.faults()).toHaveLength(1);
    await runner!.runLateStartCheck(s.clock.now());
    await runner!.runUrgentJob(s.clock.now());
  });
});
