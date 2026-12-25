import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { WeekdaySchema, type EventEnvelope } from "@my-wife/contracts";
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
  /** When the latest carry-over question expires. */
  const expiresAt = () =>
    (events.filter((e) => e.type === "ask.carry_over").at(-1)!.payload as { expiresAt: string })
      .expiresAt;
  return {
    expiresAt,
    create,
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
    const early = (await s.post("/sessions/start", { taskId: id })).json().data.session.id;
    // The deferral is over 6 hours after the expiry (#1811); restart so a session is still open.
    const bound = Date.parse(s.expiresAt()) + 360 * MINUTE_MS;
    s.setNow(bound - 5 * MINUTE_MS);
    await s.post(`/sessions/${early}/stop`);
    const started = await s.post("/sessions/start", { taskId: id, durationMinutes: 240 });
    s.setNow(bound);

    expect((await s.dayEnd()).carried).toEqual([id]);

    expect(await s.active(id)).toBeNull();
    expect(s.endedOf(started.json().data.session.id)).toHaveLength(1);
  });
});

describe("an expiring question and an open session (#1811)", () => {
  const HOUR_MS = 60 * MINUTE_MS;
  const DEFER_MS = 6 * HOUR_MS;

  /** A task with no time window, asked about at day end, then started just before expiry. */
  async function asked() {
    const s = await setup({ "schedule.carry_over_rule": "ask" }, { carryOverAskExpiryMs: HOUR_MS });
    const id = await s.create();
    s.setNow(END + MINUTE_MS);
    expect((await s.dayEnd()).asked).toEqual([id]);
    const expiry = Date.parse(s.expiresAt());
    const startAt = async (ms: number) => {
      s.setNow(ms);
      const res = await s.post("/sessions/start", { taskId: id, durationMinutes: 240 });
      return res.json().data.session.id as string;
    };
    const runAt = async (ms: number) => {
      s.setNow(ms);
      return s.dayEnd();
    };
    return { ...s, id, expiry, startAt, runAt };
  }

  const NOTHING = { carried: [], asked: [], failed: [] };

  it.each(["running", "paused"])("keeps the %s session when the question expires", async (kind) => {
    const s = await asked();
    const sessionId = await s.startAt(s.expiry - MINUTE_MS);
    if (kind === "paused") await s.post(`/sessions/${sessionId}/pause`);

    expect(await s.runAt(s.expiry)).toEqual(NOTHING);
    expect(await s.runAt(s.expiry + MINUTE_MS)).toEqual(NOTHING);

    expect((await s.active(s.id)).id).toBe(sessionId);
    expect(s.endedOf(sessionId)).toHaveLength(0);
    expect(await s.task(s.id)).toMatchObject({ state: "in_progress", day: "2026-11-23" });
  });

  it("applies the expiry on the first run after the session ends", async () => {
    const s = await asked();
    const sessionId = await s.startAt(s.expiry - MINUTE_MS);
    await s.runAt(s.expiry);
    s.setNow(s.expiry + HOUR_MS);
    await s.post(`/sessions/${sessionId}/stop`);

    expect((await s.dayEnd()).carried).toEqual([s.id]);

    expect(await s.task(s.id)).toMatchObject({ state: "planned", carriedCount: 1 });
    expect(await s.dayEnd()).toEqual(NOTHING);
  });

  it("applies the expiry 6 hours after it, however often the session restarted", async () => {
    const s = await asked();
    const first = await s.startAt(s.expiry - MINUTE_MS);
    s.setNow(s.expiry + DEFER_MS - 2 * MINUTE_MS);
    await s.post(`/sessions/${first}/stop`);
    const sessionId = await s.startAt(s.expiry + DEFER_MS - 2 * MINUTE_MS);
    expect(await s.runAt(s.expiry + DEFER_MS - 1)).toEqual(NOTHING);

    expect((await s.runAt(s.expiry + DEFER_MS)).carried).toEqual([s.id]);

    expect(await s.active(s.id)).toBeNull();
    expect(s.endedOf(sessionId)).toHaveLength(1);
  });

  it("still ends the session when the question is answered", async () => {
    const s = await asked();
    const sessionId = await s.startAt(s.expiry - MINUTE_MS);
    await s.runAt(s.expiry);

    const res = await s.post("/tasks/carry-over-answer", {
      taskId: s.id,
      questionId: `carry-${s.id}-0`,
      value: "roll_forward",
    });

    expect(res.statusCode).toBe(200);
    expect(await s.active(s.id)).toBeNull();
    expect(s.endedOf(sessionId)).toHaveLength(1);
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

describe("a session ended by a forced carry is not finished early (#1795)", () => {
  /** A task with a time window, so that the day has a block for it. */
  async function cutSession(settings: Record<string, unknown>) {
    const s = await setup(settings);
    const window = { start: "22:00", end: "23:00" };
    const row = await s.post("/timetable-rows", {
      name: "Write report",
      ...window,
      type: "task",
      repeatDays: WeekdaySchema.options,
    });
    expect(row.statusCode).toBe(201);
    const created = await s.post("/tasks", {
      title: "Write report",
      day: "2026-11-23",
      window,
      kind: "desk",
      estimatedMinutes: 30,
      monitoringProfile: "none",
    });
    const id = created.json().data.task.id as string;
    const start = async () =>
      (await s.post("/sessions/start", { taskId: id })).json().data.session.id as string;
    const first = await start();
    s.setNow(LIMIT - 5 * MINUTE_MS);
    await s.post(`/sessions/${first}/stop`);
    const sessionId = await start();
    s.setNow(LIMIT);
    await s.dayEnd();
    const session = async (sid: string) => (await s.get(`/sessions/${sid}`)).session;
    const block = async (day: string) =>
      (await s.get(`/timetable-rows/day/${day}`)).blocks.find(
        (r: { occurrence: { id: string | null } }) => r.occurrence.id === id,
      ).occurrence;
    return { ...s, id, first, sessionId, session, block };
  }

  it("marks the session the carry cut short, and not one the user stopped", async () => {
    const s = await cutSession({ "schedule.carry_over_rule": "roll_forward" });

    expect((await s.session(s.sessionId)).endedByCarryOver).toBe(true);
    expect((await s.session(s.first)).endedByCarryOver).toBeUndefined();
  });

  it("shows the carried task ticked done later as done", async () => {
    const s = await cutSession({ "schedule.carry_over_rule": "roll_forward" });
    s.setNow(LIMIT + 10 * MINUTE_MS);

    expect((await s.post("/tasks/complete", { taskId: s.id })).statusCode).toBe(200);

    expect((await s.block("2026-11-24")).state).toBe("done");
  });

  it("shows the asked task finished after the answer as done", async () => {
    const s = await cutSession({ "schedule.carry_over_rule": "ask" });
    await s.post("/tasks/carry-over-answer", {
      taskId: s.id,
      questionId: `carry-${s.id}-0`,
      value: "roll_forward",
    });

    await s.post("/tasks/complete", { taskId: s.id });

    expect((await s.block("2026-11-24")).state).toBe("done");
  });

  it("does not mark a session that had reached its planned end", async () => {
    const s = await setup();
    const { sessionId } = await s.openPastLimit();
    s.setNow(LIMIT + 60 * MINUTE_MS);

    await s.dayEnd();

    expect((await s.get(`/sessions/${sessionId}`)).session.endedByCarryOver).toBeUndefined();
  });
});
