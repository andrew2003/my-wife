import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MIN = 60_000;

async function setup() {
  let t = new Date("2026-11-23T08:00:00.000Z");
  const events: EventEnvelope[] = [];
  const broken = new Set<string>();
  const app = await createApp(config, {
    now: () => t,
    publish: async (e: EventEnvelope) => {
      if (broken.has(e.type)) throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => ({}),
  });
  const created = await app.inject({
    method: "POST",
    url: "/tasks",
    headers: H,
    payload: { title: "Write", day: "2026-11-23", kind: "desk", monitoringProfile: "none" },
  });
  const taskId = created.json().data.task.id as string;
  const start = () =>
    app.inject({ method: "POST", url: "/sessions/start", headers: H, payload: { taskId } });
  const first = (await start()).json().data.session.id as string;
  const advance = (ms: number) => (t = new Date(t.getTime() + ms));
  const read = async (id: string) =>
    (await app.inject({ method: "GET", url: `/sessions/${id}`, headers: H })).json().data.session;
  const sessionEvents = () =>
    events
      .filter((e) => e.type === "session.started" || e.type === "session.ended")
      .map((e) => [e.type, (e.payload as { sessionId: string }).sessionId]);
  return { app, start, first, advance, read, sessionEvents, broken, now: () => t };
}

describe("start the next pomodoro before the session job ran (#1799)", () => {
  it.each([
    ["at the planned end", 25],
    ["during the shown break", 26],
    ["after the break is over", 40],
  ])("succeeds %s", async (_name, minutes) => {
    const env = await setup();
    env.advance(minutes * MIN);
    const res = await env.start();
    expect(res.statusCode).toBe(200);
    const next = res.json().data.session;
    expect(next).toMatchObject({ phase: "work", pomodoroIndex: 2 });
    expect(await env.read(env.first)).toMatchObject({ endedAt: "2026-11-23T08:25:00.000Z" });

    // The job that runs afterwards does not account for the ended pomodoro again.
    expect(await env.app.runSessionJob(env.now())).toEqual({ ended: [], failed: [] });
    expect(env.sessionEvents()).toEqual([
      ["session.started", env.first],
      ["session.ended", env.first],
      ["session.started", next.id],
    ]);
  });

  it("still refuses while the work time runs", async () => {
    const env = await setup();
    env.advance(25 * MIN - 1);
    const res = await env.start();
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.session_already_active");
  });

  it("still refuses when a pause moved the planned end later", async () => {
    const env = await setup();
    env.advance(20 * MIN);
    await env.app.inject({ method: "POST", url: `/sessions/${env.first}/pause`, headers: H });
    env.advance(6 * MIN);
    expect((await env.start()).statusCode).toBe(409);
  });

  it("starts only one next pomodoro for two starts at once", async () => {
    const env = await setup();
    env.advance(26 * MIN);
    const codes = (await Promise.all([env.start(), env.start()])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([200, 409]);
    expect(env.sessionEvents().filter(([type]) => type === "session.ended")).toHaveLength(1);
  });

  it("leaves an unsent session.ended to the job, which sends it once", async () => {
    const env = await setup();
    env.advance(26 * MIN);
    env.broken.add("session.ended");
    expect((await env.start()).statusCode).toBe(500);
    env.broken.clear();
    expect((await env.start()).json().data.session.pomodoroIndex).toBe(2);
    expect((await env.app.runSessionJob(env.now())).ended).toEqual([env.first]);
    expect((await env.app.runSessionJob(env.now())).ended).toEqual([]);
    expect(env.sessionEvents().filter(([type]) => type === "session.ended")).toHaveLength(1);
  });
});
