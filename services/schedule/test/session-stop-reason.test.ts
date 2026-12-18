import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  DayTimetableResponseSchema,
  StartSessionRequestSchema,
  StartSessionResponseSchema,
  StopSessionRequestSchema,
  StopSessionResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const DATE = "2026-12-16";
let clock = new Date("2026-12-15T23:00:00Z");

async function setup() {
  clock = new Date("2026-12-15T23:00:00Z");
  const app = await createApp(config, {
    now: () => clock,
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh" }),
  });
  const post = (url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers: H, payload: payload as object });
  const task = async (estimatedMinutes = 60) =>
    (
      await post("/tasks", {
        title: "Deep work",
        day: DATE,
        window: { start: "09:00", end: "10:00" },
        estimatedMinutes,
        monitoringProfile: "camera",
        kind: "desk",
      })
    ).json().data.task as { id: string };
  const day = async () => {
    const res = await app.inject({ method: "GET", url: `/timetable-rows/day/${DATE}`, headers: H });
    expect(DayTimetableResponseSchema.safeParse(res.json()).success).toBe(true);
    return res.json().data.blocks as Array<{
      occurrence: { pomodoroIndex: number | null; pomodoroCount: number | null };
    }>;
  };
  return { app, post, task, day };
}

describe("POST /sessions/start schemas", () => {
  it("accepts the documented request and answers the documented response", async () => {
    const { post, task } = await setup();
    const t = await task();
    expect(StartSessionRequestSchema.safeParse({ taskId: t.id, durationMinutes: 25 }).success).toBe(
      true,
    );
    expect(StartSessionRequestSchema.safeParse({ durationMinutes: 25 }).success).toBe(false);
    const res = await post("/sessions/start", { taskId: t.id });
    expect(StartSessionResponseSchema.safeParse(res.json()).success).toBe(true);
    const refused = await post("/sessions/start", { taskId: t.id });
    expect(refused.statusCode).toBe(409);
    expect(StartSessionResponseSchema.safeParse(refused.json()).success).toBe(true);
  });
});

describe("POST /sessions/:id/stop with a reason", () => {
  it("stores the reason and stops the session", async () => {
    const { post, task } = await setup();
    const t = await task();
    clock = new Date("2026-12-16T02:00:00Z");
    const id = (await post("/sessions/start", { taskId: t.id })).json().data.session.id;
    clock = new Date("2026-12-16T02:10:00Z");
    expect(StopSessionRequestSchema.safeParse({ reason: "interruption" }).success).toBe(true);
    const res = await post(`/sessions/${id}/stop`, { reason: "interruption" });
    expect(res.statusCode).toBe(200);
    expect(StopSessionResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(res.json().data.session).toMatchObject({
      endedAt: "2026-12-16T02:10:00.000Z",
      stopReason: "interruption",
    });
  });

  it("still stops with no body, and keeps no reason", async () => {
    const { post, task } = await setup();
    const t = await task();
    const id = (await post("/sessions/start", { taskId: t.id })).json().data.session.id;
    const res = await post(`/sessions/${id}/stop`, undefined);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.session.stopReason).toBeNull();
  });

  it("rejects an unknown reason and does not stop", async () => {
    const { app, post, task } = await setup();
    const t = await task();
    const id = (await post("/sessions/start", { taskId: t.id })).json().data.session.id;
    const res = await post(`/sessions/${id}/stop`, { reason: "bored" });
    expect(res.statusCode).toBe(400);
    const read = await app.inject({ method: "GET", url: `/sessions/${id}`, headers: H });
    expect(read.json().data.session.endedAt).toBeNull();
  });

  it("keeps the first reason when stopped twice", async () => {
    const { post, task } = await setup();
    const t = await task();
    const id = (await post("/sessions/start", { taskId: t.id })).json().data.session.id;
    await post(`/sessions/${id}/stop`, { reason: "restroom" });
    const again = await post(`/sessions/${id}/stop`, { reason: "water" });
    expect(again.json().data.session.stopReason).toBe("restroom");
  });
});

describe("day block pomodoro index and count", () => {
  it("shows 1 of 2 on a not-started block, then 2 of 2 after one completed session", async () => {
    const { post, task, day } = await setup();
    await post("/timetable-rows", {
      start: "09:00",
      end: "10:00",
      name: "Deep work",
      type: "task",
      monitored: true,
      repeatDays: ["wednesday"],
    });
    const t = await task(50);
    expect((await day())[0]!.occurrence).toMatchObject({ pomodoroIndex: 1, pomodoroCount: 2 });
    clock = new Date("2026-12-16T02:00:00Z");
    const id = (await post("/sessions/start", { taskId: t.id })).json().data.session.id;
    clock = new Date("2026-12-16T02:25:00Z");
    await post(`/sessions/${id}/stop`, {});
    expect((await day())[0]!.occurrence).toMatchObject({ pomodoroIndex: 2, pomodoroCount: 2 });
  });

  it("is null on a block with no plan task", async () => {
    const { post, day } = await setup();
    await post("/timetable-rows", {
      start: "09:00",
      end: "10:00",
      name: "Deep work",
      type: "task",
      monitored: true,
      repeatDays: ["wednesday"],
    });
    expect((await day())[0]!.occurrence).toMatchObject({
      pomodoroIndex: null,
      pomodoroCount: null,
    });
  });
});
