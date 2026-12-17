import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  parseEvent,
  PauseSessionResponseSchema,
  ResumeSessionResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MIN = 60_000;
const START = "2026-11-23T08:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(START) + minutes * MIN).toISOString();

async function setup(settings: Record<string, unknown> = {}) {
  let t = new Date(START);
  const events: EventEnvelope[] = [];
  let busDown = false;
  const app = await createApp(config, {
    now: () => t,
    readSettings: async () => settings,
    publish: (e: EventEnvelope) => {
      if (busDown) throw new Error("bus down");
      events.push(e);
    },
  });
  const post = (url: string, payload?: object, headers: Record<string, string> = H) =>
    app.inject({ method: "POST", url, headers, ...(payload ? { payload } : {}) });
  const start = async (durationMinutes = 50) => {
    const created = await post("/tasks", {
      title: "Write",
      day: "2026-11-23",
      kind: "desk",
      monitoringProfile: "none",
    });
    const taskId = created.json().data.task.id as string;
    const res = await post("/sessions/start", { taskId, durationMinutes });
    return { id: res.json().data.session.id as string, taskId };
  };
  return {
    app,
    events,
    post,
    start,
    read: async (id: string) =>
      (await app.inject({ method: "GET", url: `/sessions/${id}`, headers: H })).json().data.session,
    pause: (id: string) => post(`/sessions/${id}/pause`),
    resume: (id: string) => post(`/sessions/${id}/resume`),
    goto: (minutes: number) => (t = new Date(at(minutes))),
    setBusDown: (v: boolean) => (busDown = v),
    types: () => events.map((e) => e.type),
  };
}

describe("pause the pomodoro clock", () => {
  it("shows the session paused and stops the remaining time", async () => {
    const s = await setup();
    const { id } = await s.start();
    s.goto(10);
    const res = await s.pause(id);
    expect(res.statusCode).toBe(200);
    expect(PauseSessionResponseSchema.safeParse(res.json()).success).toBe(true);
    s.goto(17);
    const view = await s.read(id);
    expect(view.pause).toEqual({ startedAt: at(10), endsAt: at(20) });
    expect(view.monitoringPaused).toBe(true);
    expect(view.remainingSeconds).toBe(40 * 60);
    expect(view.plannedEndAt).toBe(at(50));
    expect(view.phase).toBe("work");
  });

  it("moves the planned end later by the paused time on resume", async () => {
    const s = await setup();
    const { id } = await s.start();
    s.goto(10);
    await s.pause(id);
    s.goto(17);
    const res = await s.resume(id);
    expect(res.statusCode).toBe(200);
    expect(ResumeSessionResponseSchema.safeParse(res.json()).success).toBe(true);
    const view = res.json().data.session;
    expect(view.pause).toBeNull();
    expect(view.monitoringPaused).toBe(false);
    expect(view.plannedEndAt).toBe(at(57));
    expect(view.remainingSeconds).toBe(40 * 60);
  });

  it("adds up several pauses", async () => {
    const s = await setup();
    const { id } = await s.start();
    s.goto(10);
    await s.pause(id);
    s.goto(13);
    await s.resume(id);
    s.goto(20);
    await s.pause(id);
    s.goto(22);
    const view = (await s.resume(id)).json().data.session;
    expect(view.plannedEndAt).toBe(at(55));
  });

  it("does not end a paused session, and ends it at the moved planned end", async () => {
    const s = await setup();
    const { id } = await s.start(5);
    s.goto(4);
    await s.pause(id);
    expect((await s.app.runSessionJob(new Date(at(8)))).ended).toEqual([]);
    s.goto(8);
    await s.resume(id);
    expect((await s.app.runSessionJob(new Date(at(8.5)))).ended).toEqual([]);
    expect((await s.app.runSessionJob(new Date(at(9)))).ended).toEqual([id]);
    expect(s.events.find((e) => e.type === "session.ended")?.payload).toMatchObject({
      endedAt: at(9),
    });
  });

  it("runs the clock again once the longest pause is over", async () => {
    const s = await setup({ "monitor.break_max_minutes": 3 });
    const { id } = await s.start();
    s.goto(10);
    await s.pause(id);
    s.goto(20);
    const view = await s.read(id);
    expect(view.pause).toBeNull();
    expect(view.monitoringPaused).toBe(false);
    expect(view.plannedEndAt).toBe(at(53));
    expect(view.remainingSeconds).toBe(33 * 60);
    // A late resume closes the pause without crediting more than the limit.
    expect((await s.resume(id)).json().data.session.plannedEndAt).toBe(at(53));
  });

  it("accepts a new pause after an expired one that was never resumed", async () => {
    const s = await setup({ "monitor.break_max_minutes": 3 });
    const { id } = await s.start();
    await s.pause(id);
    s.goto(10);
    expect((await s.pause(id)).statusCode).toBe(200);
    s.goto(12);
    expect((await s.resume(id)).json().data.session.plannedEndAt).toBe(at(55));
  });

  it("stops a paused session early", async () => {
    const s = await setup();
    const { id } = await s.start();
    s.goto(10);
    await s.pause(id);
    s.goto(12);
    const view = (await s.post(`/sessions/${id}/stop`)).json().data.session;
    expect(view).toMatchObject({ endedAt: at(12), pause: null, monitoringPaused: false });
    expect(view.phase).toBe("done");
  });

  it("starts the pomodoro break at the moved planned end", async () => {
    const s = await setup();
    const { id } = await s.start(25);
    s.goto(10);
    await s.pause(id);
    s.goto(12);
    await s.resume(id);
    s.goto(27.5);
    const view = await s.read(id);
    expect(view.phase).toBe("break");
    expect(view.break.startedAt).toBe(at(27));
  });
});

describe("pause quota", () => {
  it("refuses with break.quota_exceeded once the daily quota is used up", async () => {
    const s = await setup({ "monitor.breaks_per_day": 2 });
    const first = await s.start();
    for (let i = 0; i < 2; i++) {
      expect((await s.pause(first.id)).statusCode).toBe(200);
      await s.resume(first.id);
    }
    // The quota belongs to the user's day, not to one session.
    const second = await s.start();
    const refused = await s.pause(second.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("break.quota_exceeded");
    expect(PauseSessionResponseSchema.safeParse(refused.json()).success).toBe(true);
    expect((await s.read(second.id)).pause).toBeNull();
  });

  it("uses the registry default quota", async () => {
    const s = await setup();
    const { id } = await s.start();
    for (let i = 0; i < 6; i++) {
      await s.pause(id);
      await s.resume(id);
    }
    expect((await s.pause(id)).json().error.code).toBe("break.quota_exceeded");
  });

  it.each([
    ["Asia/Ho_Chi_Minh", "2026-11-23T16:59:00.000Z", "2026-11-23T17:01:00.000Z", 200],
    ["UTC", "2026-11-23T16:59:00.000Z", "2026-11-23T17:01:00.000Z", 409],
  ])("counts the day in the user's time zone (%s)", async (zone, one, two, status) => {
    const s = await setup({ "monitor.breaks_per_day": 1, "calendar.time_zone": zone });
    const minutes = (iso: string) => (Date.parse(iso) - Date.parse(START)) / MIN;
    s.goto(minutes(one) - 1);
    const { id } = await s.start();
    s.goto(minutes(one));
    await s.pause(id);
    await s.resume(id);
    s.goto(minutes(two));
    expect((await s.pause(id)).statusCode).toBe(status);
  });
});

describe("pause refusals", () => {
  it("refuses a second pause and a resume without a pause", async () => {
    const s = await setup();
    const { id } = await s.start();
    expect((await s.resume(id)).json().error.code).toBe("break.not_running");
    await s.pause(id);
    expect((await s.pause(id)).json().error.code).toBe("break.already_running");
  });

  it("refuses to pause a session whose work time is over", async () => {
    const s = await setup();
    const { id } = await s.start(25);
    s.goto(26);
    const res = await s.pause(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.session_invalid_state");
  });

  it("requires the owner", async () => {
    const s = await setup();
    const { id } = await s.start();
    for (const action of ["pause", "resume"]) {
      const url = `/sessions/${id}/${action}`;
      expect((await s.post(url, undefined, {})).statusCode).toBe(401);
      expect((await s.post(url, undefined, { "x-user-id": "u2" })).statusCode).toBe(404);
    }
  });
});

describe("pause events", () => {
  it("announces the pause and the resume and records no fault", async () => {
    const s = await setup();
    const { id, taskId } = await s.start();
    s.goto(1);
    await s.pause(id);
    s.goto(3);
    await s.resume(id);
    const mine = s.events.filter((e) => /^session\.(paused|resumed)$/.test(e.type));
    expect(mine.map((e) => e.payload)).toEqual([
      { sessionId: id, taskId, pausedAt: at(1), resumeBy: at(11) },
      { sessionId: id, taskId, resumedAt: at(3) },
    ]);
    for (const e of mine) expect(parseEvent(e).success).toBe(true);
    expect(s.types().filter((t) => /fault|late/.test(t))).toEqual([]);
  });

  it("changes nothing when an event cannot be published", async () => {
    const s = await setup({ "monitor.breaks_per_day": 1 });
    const { id } = await s.start();
    s.setBusDown(true);
    expect((await s.pause(id)).statusCode).toBe(500);
    expect((await s.read(id)).pause).toBeNull();
    s.setBusDown(false);
    expect((await s.pause(id)).statusCode).toBe(200);
    s.setBusDown(true);
    expect((await s.resume(id)).statusCode).toBe(500);
    expect((await s.read(id)).pause).not.toBeNull();
  });
});
