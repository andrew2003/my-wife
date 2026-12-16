import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { DayTimetableResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// 2026-12-16 is a Wednesday; zone Asia/Ho_Chi_Minh (UTC+7) by default settings.
const DATE = "2026-12-16";
let clock = new Date("2026-12-15T23:00:00Z"); // 06:00 local

async function setup(settings: Record<string, unknown> = {}) {
  clock = new Date("2026-12-15T23:00:00Z");
  const app = await createApp(config, {
    now: () => clock,
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh", ...settings }),
  });
  const post = (url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers: H, payload: payload as object });
  const row = async (over: Record<string, unknown>) =>
    (
      await post("/timetable-rows", {
        start: "09:00",
        end: "10:00",
        name: "Deep work",
        type: "task",
        monitored: true,
        repeatDays: ["wednesday"],
        ...over,
      })
    ).json().data.row as { id: string };
  const task = async (over: Record<string, unknown> = {}) =>
    (
      await post("/tasks", {
        title: "Deep work",
        day: DATE,
        window: { start: "09:00", end: "10:00" },
        estimatedMinutes: 60,
        energyLevel: null,
        definitionOfDone: null,
        monitoringProfile: "camera",
        kind: "desk",
        ...over,
      })
    ).json().data.task as { id: string };
  const day = async () => {
    const res = await app.inject({ method: "GET", url: `/timetable-rows/day/${DATE}`, headers: H });
    expect(DayTimetableResponseSchema.safeParse(res.json()).success).toBe(true);
    return res.json().data.blocks as Array<{ id: string; occurrence: Record<string, any> }>;
  };
  return { app, post, row, task, day };
}

describe("GET /timetable-rows/day/:date occurrences", () => {
  it("links a task block to its plan task with UTC times and state", async () => {
    const { row, task, day } = await setup();
    const r = await row({});
    const t = await task();
    const [b] = await day();
    expect(b!.id).toBe(r.id);
    expect(b!.occurrence).toMatchObject({
      id: t.id,
      state: "upcoming",
      startsAt: "2026-12-16T02:00:00.000Z",
      endsAt: "2026-12-16T03:00:00.000Z",
      minutesLate: null,
      routine: null,
    });
  });

  it("follows start, lateness and finish early", async () => {
    const { post, row, task, day } = await setup();
    await row({});
    const t = await task();
    clock = new Date("2026-12-16T02:20:00Z");
    expect((await day())[0]!.occurrence).toMatchObject({ state: "in_progress", minutesLate: 20 });
    await post("/sessions/start", { taskId: t.id });
    clock = new Date("2026-12-16T02:30:00Z");
    await post(`/tasks/${t.id}/finish-early`, {});
    expect((await day())[0]!.occurrence).toMatchObject({
      state: "finished_early",
      minutesLate: 20,
    });
  });

  it("shows a granted leave and a missed block", async () => {
    const { post, row, task, day } = await setup();
    await row({});
    const t = await task();
    await post(`/tasks/${t.id}/leave`, { reason: "doctor" });
    expect((await day())[0]!.occurrence.state).toBe("leave_granted");
    const other = await setup();
    await other.row({});
    await other.task();
    clock = new Date("2026-12-16T04:00:00Z");
    expect((await other.day())[0]!.occurrence.state).toBe("missed");
  });

  it("describes a lunch block: button check-in, reminder time, then done", async () => {
    const { post, row, day } = await setup({ "routine.meals.level": "track" });
    await row({
      start: "12:00",
      end: "12:45",
      name: "Lunch",
      type: "routine_block",
      monitored: false,
    });
    clock = new Date("2026-12-16T05:05:00Z");
    const [before] = await day();
    expect(before!.occurrence).toMatchObject({
      id: `lunch:${DATE}`,
      state: "in_progress",
      routine: { routineId: "lunch", checkinKind: "button" },
    });
    expect(typeof before!.occurrence.routine.reminderAt).toBe("string");
    clock = new Date("2026-12-16T05:10:00Z"); // 12:10 local
    await post("/routines/checkins", { routineId: "lunch" });
    const [after] = await day();
    expect(after!.occurrence).toMatchObject({ state: "done", minutesLate: 10 });
  });

  it("reports a reminder-only routine", async () => {
    const { row, day } = await setup({ "routine.meals.level": "remind" });
    await row({
      start: "12:00",
      end: "12:45",
      name: "Lunch",
      type: "routine_block",
      monitored: false,
    });
    const [b] = await day();
    expect(b!.occurrence.routine.checkinKind).toBe("reminder_only");
    expect(b!.occurrence.state).toBe("upcoming");
  });

  it("returns no blocks on a day off", async () => {
    const { post, row, app } = await setup();
    await row({});
    await post("/days-off", { date: DATE });
    const res = await app.inject({ method: "GET", url: `/timetable-rows/day/${DATE}`, headers: H });
    expect(res.json().data).toMatchObject({ dayOff: true, blocks: [] });
  });
});
