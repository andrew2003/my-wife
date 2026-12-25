import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemorySessionStore, type ScheduleDeps } from "../src/index";

/** #1778: a focus session cannot hold back the day-end carry without limit. */
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MINUTE_MS = 60_000;

/** `midnight` is the local midnight that ends 2026-11-23 in the zone. */
const ZONES = [
  { zone: "Asia/Ho_Chi_Minh", midnight: "2026-11-23T17:00:00.000Z" },
  { zone: "America/New_York", midnight: "2026-11-24T05:00:00.000Z" },
];

async function setup(settings: Record<string, unknown> = {}, deps: ScheduleDeps = {}) {
  const events: EventEnvelope[] = [];
  const sessions = createMemorySessionStore();
  let current = new Date("2026-11-22T03:00:00.000Z");
  const app = await createApp(config, {
    ...deps,
    sessionStore: sessions,
    now: () => current,
    publish: (e) => void events.push(e),
    readSettings: async () => settings,
  });
  const post = (url: string, payload?: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers: H, ...(payload ? { payload } : {}) });
  const create = async (day: string) => {
    const res = await post("/tasks", {
      title: "Write report",
      day,
      kind: "desk",
      estimatedMinutes: 30,
      monitoringProfile: "none",
    });
    return res.json().data.task.id as string;
  };
  const task = async (id: string) =>
    (await app.inject({ method: "GET", url: `/tasks/${id}`, headers: H })).json().data.task;
  const setNow = (ms: number) => void (current = new Date(ms));
  const dayEnd = () => app.runDayEndJob(current);
  return { app, events, sessions, post, create, task, setNow, dayEnd };
}

describe("session length limit", () => {
  it.each([241, 1_000_000_000_000, Number.MAX_SAFE_INTEGER])(
    "refuses %s minutes and stores nothing",
    async (durationMinutes) => {
      const s = await setup();
      const id = await s.create("2026-11-22");
      const published = s.events.length;

      const res = await s.post("/sessions/start", { taskId: id, durationMinutes });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("schedule.invalid_request");
      expect(s.sessions.all()).toEqual([]);
      expect(s.events).toHaveLength(published);
      expect(await s.task(id)).toMatchObject({ state: "planned" });
    },
  );

  it.each([
    { max: undefined, minutes: 240 },
    { max: 60, minutes: 60 },
  ])("accepts the longest length (configured: $max)", async ({ max, minutes }) => {
    const s = await setup({}, { sessionMaxMinutes: max });
    const id = await s.create("2026-11-22");
    const res = await s.post("/sessions/start", { taskId: id, durationMinutes: minutes });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.session.durationMinutes).toBe(minutes);
  });

  it("refuses above a configured limit", async () => {
    const s = await setup({}, { sessionMaxMinutes: 60 });
    const id = await s.create("2026-11-22");
    const res = await s.post("/sessions/start", { taskId: id, durationMinutes: 61 });
    expect(res.statusCode).toBe(400);
    expect(s.sessions.all()).toEqual([]);
  });

  it("cuts a longer pomodoro setting to the limit when no length is sent", async () => {
    const s = await setup({ "schedule.pomodoro_work_minutes": 1_000_000_000_000 });
    const id = await s.create("2026-11-22");
    const res = await s.post("/sessions/start", { taskId: id });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.session.durationMinutes).toBe(240);
  });
});

describe.each(ZONES)("carry deferral limit in $zone", ({ zone, midnight }) => {
  const end = Date.parse(midnight);

  it.each([
    { deferMinutes: undefined, limit: 360 },
    { deferMinutes: 30, limit: 30 },
  ])(
    "carries a task whose session is restarted again and again (limit $limit min)",
    async ({ deferMinutes, limit }) => {
      const s = await setup(
        { "calendar.time_zone": zone },
        {
          carryOverMaxSessionDeferMs:
            deferMinutes === undefined ? undefined : deferMinutes * MINUTE_MS,
        },
      );
      const id = await s.create("2026-11-23");
      s.setNow(end - 10 * MINUTE_MS);
      const start = async () =>
        (await s.post("/sessions/start", { taskId: id })).json().data.session.id as string;
      let sessionId = await start();

      // Restarted every 20 minutes, always before the 25-minute session runs out.
      for (let at = end + 10 * MINUTE_MS; at < end + limit * MINUTE_MS; at += 20 * MINUTE_MS) {
        s.setNow(at);
        await s.post(`/sessions/${sessionId}/stop`);
        sessionId = await start();
        expect((await s.dayEnd()).carried).toEqual([]);
      }
      s.setNow(end + limit * MINUTE_MS - 1);
      expect((await s.dayEnd()).carried).toEqual([]);

      s.setNow(end + limit * MINUTE_MS);
      expect((await s.dayEnd()).carried).toEqual([id]);
      expect(await s.task(id)).toMatchObject({ day: "2026-11-24", carriedCount: 1 });
    },
  );
});
