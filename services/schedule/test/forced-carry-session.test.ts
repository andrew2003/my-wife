import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemorySessionStore, type ScheduleDeps } from "../src/index";

/** A task the day-end job carries or asks about never keeps an open session (#1789). */
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MINUTE_MS = 60_000;
/** The local midnight that ends 2026-11-23 in Asia/Ho_Chi_Minh. */
const END = Date.parse("2026-11-23T17:00:00.000Z");
const LIMIT = END + 360 * MINUTE_MS;

async function setup(settings: Record<string, unknown> = {}, deps: ScheduleDeps = {}) {
  const events: EventEnvelope[] = [];
  const failing = new Set<string>();
  const sessions = createMemorySessionStore();
  let current = new Date(END - 10 * MINUTE_MS);
  const app = await createApp(config, {
    ...deps,
    sessionStore: sessions,
    now: () => current,
    publish: (e) => {
      if (failing.has(e.type)) throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh", ...settings }),
  });
  const post = (url: string, payload?: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers: H, ...(payload ? { payload } : {}) });
  const get = async (url: string) =>
    (await app.inject({ method: "GET", url, headers: H })).json().data;
  const create = async () => {
    const res = await post("/tasks", {
      title: "Write report",
      day: "2026-11-23",
      kind: "desk",
      estimatedMinutes: 30,
      monitoringProfile: "none",
    });
    return res.json().data.task.id as string;
  };
  const task = async (id: string) => (await get(`/tasks/${id}`)).task;
  const active = async (id: string) => (await get(`/sessions/active?taskId=${id}`)).session;
  const setNow = (ms: number) => void (current = new Date(ms));
  const dayEnd = () => app.runDayEndJob(current);
  const start = async (taskId: string) =>
    (await post("/sessions/start", { taskId })).json().data.session.id as string;
  /** A session restarted just before the limit, so it is still open when the limit passes. */
  const openPastLimit = async () => {
    const id = await create();
    const first = await start(id);
    setNow(LIMIT - 5 * MINUTE_MS);
    await post(`/sessions/${first}/stop`);
    const sessionId = await start(id);
    setNow(LIMIT);
    return { id, sessionId };
  };
  const endedOf = (sessionId: string) =>
    events.filter(
      (e) =>
        e.type === "session.ended" && (e.payload as { sessionId: string }).sessionId === sessionId,
    );
  return {
    app,
    events,
    failing,
    sessions,
    post,
    get,
    task,
    active,
    setNow,
    dayEnd,
    openPastLimit,
    endedOf,
  };
}

describe.each(["roll_forward", "lower_priority"])("forced carry (%s)", (rule) => {
  const settings = { "schedule.carry_over_rule": rule };

  it("ends the open session once, at the time of the carry", async () => {
    const s = await setup(settings);
    const { id, sessionId } = await s.openPastLimit();

    expect((await s.dayEnd()).carried).toEqual([id]);

    expect(await s.task(id)).toMatchObject({ state: "planned", day: "2026-11-24" });
    expect(await s.active(id)).toBeNull();
    expect((await s.get(`/sessions/${sessionId}`)).session.endedAt).toBe(
      new Date(LIMIT).toISOString(),
    );
    await s.app.runSessionJob(new Date(LIMIT));
    expect(s.endedOf(sessionId)).toHaveLength(1);
  });

  it("refuses to finish the carried task early, as it is not running", async () => {
    const s = await setup(settings);
    const { id } = await s.openPastLimit();
    await s.dayEnd();

    const res = await s.post(`/tasks/${id}/finish-early`);

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.finish_early_invalid_state");
    expect(await s.task(id)).toMatchObject({ state: "planned" });
  });

  it("starts a new session on the carried task", async () => {
    const s = await setup(settings);
    const { id, sessionId } = await s.openPastLimit();
    await s.dayEnd();

    const res = await s.post("/sessions/start", { taskId: id });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.session.id).not.toBe(sessionId);
    expect(await s.task(id)).toMatchObject({ state: "in_progress" });
    const done = await s.post(`/tasks/${id}/finish-early`);
    expect(done.statusCode).toBe(200);
    expect(done.json().data.task.state).toBe("done");
  });
});

describe("forced question with an open session past the limit", () => {
  const ask = { "schedule.carry_over_rule": "ask" };

  it("asks, ends the session and refuses finish early", async () => {
    const s = await setup(ask);
    const { id, sessionId } = await s.openPastLimit();

    expect((await s.dayEnd()).asked).toEqual([id]);

    expect(s.events.filter((e) => e.type === "ask.carry_over")).toHaveLength(1);
    expect(await s.task(id)).toMatchObject({ state: "planned", day: "2026-11-23" });
    expect(await s.active(id)).toBeNull();
    expect(s.endedOf(sessionId)).toHaveLength(1);
    expect((await s.post(`/tasks/${id}/finish-early`)).statusCode).toBe(409);
  });

  it.each(["roll_forward", "skip"])(
    "leaves no open session after a new start and the answer %s",
    async (value) => {
      const s = await setup(ask);
      const { id } = await s.openPastLimit();
      await s.dayEnd();
      const started = await s.post("/sessions/start", { taskId: id });
      expect(started.statusCode).toBe(200);

      const res = await s.post("/tasks/carry-over-answer", {
        taskId: id,
        questionId: `carry-${id}-0`,
        value,
      });

      expect(res.statusCode).toBe(200);
      expect(await s.active(id)).toBeNull();
      expect(s.endedOf(started.json().data.session.id)).toHaveLength(1);
    },
  );

  it("ends a session started after the question when the question expires", async () => {
    const s = await setup(ask, { carryOverAskExpiryMs: 60 * MINUTE_MS });
    const { id } = await s.openPastLimit();
    await s.dayEnd();
    const started = await s.post("/sessions/start", { taskId: id, durationMinutes: 240 });
    s.setNow(LIMIT + 180 * MINUTE_MS);

    expect((await s.dayEnd()).carried).toEqual([id]);

    expect(await s.active(id)).toBeNull();
    expect(s.endedOf(started.json().data.session.id)).toHaveLength(1);
  });
});

describe("publish failures during a forced carry", () => {
  it("keeps the session open when the carry cannot be announced", async () => {
    const s = await setup();
    const { id, sessionId } = await s.openPastLimit();
    s.failing.add("task.carried");

    expect((await s.dayEnd()).failed).toEqual([id]);

    expect((await s.active(id)).id).toBe(sessionId);
  });

  it("announces the session end later when it cannot be sent at once", async () => {
    const s = await setup();
    const { id, sessionId } = await s.openPastLimit();
    s.failing.add("session.ended");

    expect((await s.dayEnd()).carried).toEqual([id]);
    expect(await s.active(id)).toBeNull();

    s.failing.clear();
    await s.app.runSessionJob(new Date(LIMIT));
    expect(s.endedOf(sessionId)).toHaveLength(1);
  });
});
