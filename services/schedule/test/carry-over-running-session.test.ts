import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

/** #1297: a running focus session defers the day-end carry until it has ended. */
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const HCM = "Asia/Ho_Chi_Minh";
const NEW_YORK = "America/New_York";

/** Instants of 2026-11-23 23:50, the next midnight plus 1 minute and plus 30 minutes. */
const ZONES = [
  {
    zone: HCM,
    late: "2026-11-23T16:50:00.000Z",
    past: "2026-11-23T17:01:00.000Z",
    after: "2026-11-23T17:30:00.000Z",
  },
  {
    zone: NEW_YORK,
    late: "2026-11-24T04:50:00.000Z",
    past: "2026-11-24T05:01:00.000Z",
    after: "2026-11-24T05:30:00.000Z",
  },
];

async function setup(initial: Record<string, unknown>) {
  const settings = { ...initial };
  const events: EventEnvelope[] = [];
  let current = new Date("2026-11-22T03:00:00.000Z");
  const app = await createApp(config, {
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
  const startSession = async (taskId: string) => {
    const res = await post("/sessions/start", { taskId });
    return res.json().data.session.id as string;
  };
  const dayEnd = () => app.runDayEndJob(current);
  const setNow = (iso: string) => void (current = new Date(iso));
  const count = (type: string) => events.filter((e) => e.type === type).length;
  const carryEvents = () => count("task.carried") + count("ask.carry_over");
  return { app, settings, post, create, task, startSession, dayEnd, setNow, count, carryEvents };
}

const CASES = [
  { rule: "roll_forward", maxReached: false, outcome: "carried" },
  { rule: "lower_priority", maxReached: false, outcome: "carried" },
  { rule: "ask", maxReached: false, outcome: "asked" },
  { rule: "roll_forward", maxReached: true, outcome: "asked" },
  { rule: "lower_priority", maxReached: true, outcome: "asked" },
] as const;

describe.each(ZONES)("running session past local midnight in $zone", (z) => {
  describe.each(CASES)("rule $rule, max reached: $maxReached", (c) => {
    it.each([false, true])(
      "leaves the task alone, then handles it once (paused: %s)",
      async (paused) => {
        const s = await setup({
          "calendar.time_zone": z.zone,
          "schedule.carry_over_rule": "roll_forward",
          "schedule.carry_over_max_times": c.maxReached ? 1 : 3,
        });
        const id = await s.create(c.maxReached ? "2026-11-22" : "2026-11-23");
        if (c.maxReached) {
          s.setNow(z.zone === HCM ? "2026-11-23T03:00:00Z" : "2026-11-23T15:00:00Z");
          await s.dayEnd();
        }
        s.settings["schedule.carry_over_rule"] = c.rule;
        s.setNow(z.late);
        const sessionId = await s.startSession(id);
        if (paused) await s.post(`/sessions/${sessionId}/pause`);
        const before = await s.task(id);
        expect(before).toMatchObject({ day: "2026-11-23", state: "in_progress" });
        const published = s.carryEvents();

        s.setNow(z.past);
        expect(await s.dayEnd()).toEqual({ carried: [], asked: [], failed: [] });
        expect(await s.task(id)).toEqual(before);
        expect(s.carryEvents()).toBe(published);

        await s.post(`/sessions/${sessionId}/stop`);
        s.setNow(z.after);
        const run = await s.dayEnd();
        expect(run[c.outcome]).toEqual([id]);
        expect(await s.dayEnd()).toEqual({ carried: [], asked: [], failed: [] });
        expect(s.carryEvents()).toBe(published + 1);
      },
    );
  });

  it("lets finish-early complete the task after midnight", async () => {
    const s = await setup({ "calendar.time_zone": z.zone });
    const id = await s.create("2026-11-23");
    s.setNow(z.late);
    await s.startSession(id);
    s.setNow(z.past);
    await s.dayEnd();

    const res = await s.post(`/tasks/${id}/finish-early`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.task).toMatchObject({ state: "done", day: "2026-11-23" });
    expect(res.json().data.session.endedAt).toBe(z.past);
    s.setNow(z.after);
    await s.dayEnd();
    expect(await s.task(id)).toMatchObject({ day: "2026-11-23", carriedCount: 0 });
    expect(s.count("task.ended")).toBe(1);
    expect(s.count("session.ended")).toBe(1);
    expect(s.carryEvents()).toBe(0);
  });

  it("resumes a pause that runs across midnight and pauses again after it", async () => {
    const s = await setup({ "calendar.time_zone": z.zone, "monitor.break_max_minutes": 10 });
    const id = await s.create("2026-11-23");
    s.setNow(z.late);
    const sessionId = await s.startSession(id);
    // Paused at 23:55 local; the pause may run until 00:05.
    s.setNow(new Date(Date.parse(z.late) + 5 * 60_000).toISOString());
    expect((await s.post(`/sessions/${sessionId}/pause`)).statusCode).toBe(200);

    s.setNow(z.past);
    expect((await s.dayEnd()).carried).toEqual([]);
    const resumed = await s.post(`/sessions/${sessionId}/resume`);
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().data.session).toMatchObject({ pause: null, endedAt: null });

    const paused = await s.post(`/sessions/${sessionId}/pause`);
    expect(paused.statusCode).toBe(200);
    expect(paused.json().data.session.pause).toMatchObject({ startedAt: z.past });
    expect((await s.dayEnd()).carried).toEqual([]);
    expect((await s.post(`/sessions/${sessionId}/resume`)).statusCode).toBe(200);
    expect(await s.task(id)).toMatchObject({ day: "2026-11-23", state: "in_progress" });
    expect(s.count("session.paused")).toBe(2);
    expect(s.count("session.resumed")).toBe(2);
    expect(s.carryEvents()).toBe(0);
  });

  it("stays bounded when the client goes away while paused", async () => {
    const s = await setup({ "calendar.time_zone": z.zone, "monitor.break_max_minutes": 5 });
    const id = await s.create("2026-11-23");
    s.setNow(z.late);
    const sessionId = await s.startSession(id);
    await s.post(`/sessions/${sessionId}/pause`);

    // 25 minutes of work and at most 5 of pause end the session at 00:20 local.
    s.setNow(z.after);
    await s.app.runSessionJob(new Date(z.after));
    expect((await s.dayEnd()).carried).toEqual([id]);
    expect(await s.task(id)).toMatchObject({ day: "2026-11-24", carriedCount: 1 });
  });
});
