import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  FinishEarlyResponseSchema,
  LeaveResponseSchema,
  parseEvent,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MIN = 60_000;

// 2026-11-23T08:00Z is Monday 15:00 in the default zone (UTC+7).
function setup(settings: Record<string, unknown> = {}) {
  let t = new Date("2026-11-23T08:00:00.000Z");
  const events: EventEnvelope[] = [];
  const appP = createApp(config, {
    now: () => t,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
  });
  return { appP, events, advance: (ms: number) => (t = new Date(t.getTime() + ms)) };
}
type App = Awaited<ReturnType<typeof createApp>>;

async function mk(app: App, over: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/tasks",
    headers: H,
    payload: {
      title: "Study",
      day: "2026-11-23",
      window: { start: "16:00", end: "17:00" },
      kind: "desk",
      monitoringProfile: "camera",
      ...over,
    },
  });
  return res.json().data.task.id as string;
}
const leave = (app: App, id: string, reason: string | null = "Doctor") =>
  app.inject({
    method: "POST",
    url: `/tasks/${id}/leave`,
    headers: H,
    payload: reason === null ? {} : { reason },
  });

describe("finish a block early", () => {
  it("ends the session, emits task.ended and leaves no fault", async () => {
    const { appP, events, advance } = setup();
    const app = await appP;
    const id = await mk(app, { window: { start: "15:00", end: "16:00" } });
    await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: H,
      payload: { taskId: id },
    });
    advance(10 * MIN);
    const res = await app.inject({ method: "POST", url: `/tasks/${id}/finish-early`, headers: H });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.task.state).toBe("done");
    expect(res.json().data.session.endedAt).toBe("2026-11-23T08:10:00.000Z");
    const types = events.map((e) => e.type);
    expect(types).toContain("session.ended");
    expect(types.filter((x) => x === "task.ended")).toHaveLength(1);
    expect(types.some((x) => x.startsWith("fault"))).toBe(false);
    for (const e of events) expect(parseEvent(e).success).toBe(true);
  });

  it("refuses a block that is not running", async () => {
    const { appP } = setup();
    const app = await appP;
    const id = await mk(app);
    const res = await app.inject({ method: "POST", url: `/tasks/${id}/finish-early`, headers: H });
    expect(res.statusCode).toBe(409);
  });
});

describe("ask for leave", () => {
  it("grants leave for a block that has not started and raises no fault", async () => {
    const { appP, events } = setup();
    const app = await appP;
    const id = await mk(app);
    const res = await leave(app, id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.leave.requestedAt).toBe("2026-11-23T08:00:00.000Z");
    expect(res.json().data.task.state).toBe("skipped");
    expect(events.some((e) => e.type.startsWith("fault"))).toBe(false);
  });

  it("refuses leave for a block already started", async () => {
    const { appP, advance } = setup();
    const app = await appP;
    const id = await mk(app);
    advance(61 * MIN); // 16:01 local, past the window start
    const res = await leave(app, id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.leave_already_started");
  });

  it("refuses leave for a task that was started by the user", async () => {
    const { appP } = setup();
    const app = await appP;
    const id = await mk(app);
    await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: H,
      payload: { taskId: id },
    });
    const res = await leave(app, id);
    expect(res.json().error.code).toBe("schedule.leave_already_started");
  });

  it("requires a reason", async () => {
    const { appP } = setup();
    const app = await appP;
    const id = await mk(app);
    expect((await leave(app, id, null)).statusCode).toBe(400);
    expect((await leave(app, id, "  ")).statusCode).toBe(400);
  });

  it.each([
    [{}, 2],
    [{ "schedule.leave_per_week": 1 }, 1],
    [{ "schedule.leave_per_week": 0 }, 0],
    [{ "schedule.leave_per_week": 3 }, 3],
  ])("limits monitored leave per week from settings %j", async (settings, allowed) => {
    const { appP } = setup(settings);
    const app = await appP;
    for (let i = 0; i < allowed; i++)
      expect((await leave(app, await mk(app))).statusCode).toBe(200);
    const res = await leave(app, await mk(app));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.leave_limit_reached");
    expect(res.json().error.details).toEqual({ limit: allowed });
  });

  it("does not count unmonitored blocks or carry unused leave to the next week", async () => {
    const { appP } = setup({ "schedule.leave_per_week": 1 });
    const app = await appP;
    expect((await leave(app, await mk(app, { monitoringProfile: "none" }))).statusCode).toBe(200);
    expect((await leave(app, await mk(app))).statusCode).toBe(200);
    expect((await leave(app, await mk(app))).statusCode).toBe(409);
    // Next week (Monday 2026-11-30) has its own allowance.
    const next = await mk(app, { day: "2026-11-30" });
    expect((await leave(app, next)).statusCode).toBe(200);
  });

  it("returns 404 for an unknown task", async () => {
    const { appP } = setup();
    const app = await appP;
    expect((await leave(app, "nope")).statusCode).toBe(404);
  });
});

describe("responses parse with the contract schemas", () => {
  it("finish-early success and refusal", async () => {
    const { appP, advance } = setup();
    const app = await appP;
    const id = await mk(app, { window: { start: "15:00", end: "16:00" } });
    const refused = await app.inject({
      method: "POST",
      url: `/tasks/${id}/finish-early`,
      headers: H,
    });
    expect(refused.statusCode).toBe(409);
    expect(FinishEarlyResponseSchema.safeParse(refused.json()).success).toBe(true);
    await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: H,
      payload: { taskId: id },
    });
    advance(10 * MIN);
    const res = await app.inject({ method: "POST", url: `/tasks/${id}/finish-early`, headers: H });
    expect(FinishEarlyResponseSchema.safeParse(res.json()).success).toBe(true);
  });

  it("leave success and both refusals", async () => {
    const { appP, advance } = setup({ "schedule.leave_per_week": 1 });
    const app = await appP;
    const a = await mk(app);
    const ok = await leave(app, a);
    expect(LeaveResponseSchema.safeParse(ok.json()).success).toBe(true);
    const limit = await leave(app, await mk(app));
    expect(limit.json().error.code).toBe("schedule.leave_limit_reached");
    expect(LeaveResponseSchema.safeParse(limit.json()).success).toBe(true);
    advance(61 * MIN);
    const late = await leave(app, await mk(app, { day: "2026-11-23" }));
    expect(LeaveResponseSchema.safeParse(late.json()).success).toBe(true);
  });

  it("accepts the occurrence id of the day route", async () => {
    const { appP } = setup();
    const app = await appP;
    const taskId = await mk(app);
    const row = await app.inject({
      method: "POST",
      url: "/timetable-rows",
      headers: H,
      payload: {
        start: "16:00",
        end: "17:00",
        name: "Study",
        type: "task",
        monitored: true,
        repeatDays: ["monday"],
      },
    });
    expect(row.statusCode).toBe(201);
    const day = await app.inject({
      method: "GET",
      url: "/timetable-rows/day/2026-11-23",
      headers: H,
    });
    const blocks = day.json().data.blocks as { occurrence: { id: string | null } }[];
    const occurrenceId = blocks[0]?.occurrence.id;
    expect(occurrenceId).toBe(taskId);
    expect((await leave(app, occurrenceId!)).statusCode).toBe(200);
  });
});
