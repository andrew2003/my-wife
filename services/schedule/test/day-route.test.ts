import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { DayTimetableResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryWakeStore } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// 2026-12-16 is a Wednesday; zone Asia/Ho_Chi_Minh (UTC+7) by default settings.
const DATE = "2026-12-16";
interface DayBlockView {
  id: string;
  occurrence: {
    id: string | null;
    state: string;
    minutesLate: number | null;
    routine: { routineId: string; checkinKind: string; reminderAt: string | null } | null;
  };
}
let clock = new Date("2026-12-15T23:00:00Z"); // 06:00 local

async function setup(settings: Record<string, unknown> = {}) {
  clock = new Date("2026-12-15T23:00:00Z");
  const wakeStore = createMemoryWakeStore();
  const app = await createApp(config, {
    wakeStore,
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
    return res.json().data.blocks as DayBlockView[];
  };
  return { app, post, row, task, day, wakeStore };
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
    expect((await day())[0]!.occurrence).toMatchObject({ state: "in_progress", minutesLate: null });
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
    expect(typeof before!.occurrence.routine?.reminderAt).toBe("string");
    clock = new Date("2026-12-16T05:10:00Z"); // 12:10 local
    await post("/routines/checkins", { routineId: "lunch" });
    const [after] = await day();
    expect(after!.occurrence).toMatchObject({ state: "done", minutesLate: 10 });
  });

  it.each([
    ["first stored after the deadline", "2026-12-16T12:00:00Z", "done"],
    ["first stored before the deadline", "2026-12-15T23:00:00Z", "missed"],
  ])("%s: opened %s, the block is %s", async (_name, firstOpen, state) => {
    const { app, row, day } = await setup({ "routine.meals.level": "track" });
    await row({ start: "12:00", end: "12:45", name: "Lunch", type: "routine_block" });
    clock = new Date(firstOpen);
    await app.inject({ method: "GET", url: "/routines", headers: H });
    clock = new Date("2026-12-16T12:00:00Z");
    expect((await day())[0]!.occurrence.state).toBe(state);
  });

  it("does not show a block as missed on a day before the routine was raised", async () => {
    const { post, row, day } = await setup({ "routine.meals.level": "remind" });
    await row({ start: "12:00", end: "12:45", name: "Lunch", type: "routine_block" });
    clock = new Date("2026-12-16T12:00:00Z"); // 19:00 local, after the block.
    await post("/routines/level-changes", { routineId: "lunch", from: "remind", to: "track" });
    expect((await day())[0]!.occurrence.state).toBe("done");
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
    expect(b!.occurrence.routine?.checkinKind).toBe("reminder_only");
    expect(b!.occurrence.state).toBe("upcoming");
  });

  it("returns no blocks on a day off", async () => {
    const { post, row, app } = await setup();
    await row({});
    await post("/days-off", { date: DATE });
    const res = await app.inject({ method: "GET", url: `/timetable-rows/day/${DATE}`, headers: H });
    expect(res.json().data).toMatchObject({ dayOff: true, blocks: [] });
  });

  it("shows a wake-up block: photo check-in, reminder at the wake time, done on receipt", async () => {
    const { row, day, wakeStore } = await setup({ "routine.wake.level": "commit" });
    await row({
      start: "06:00",
      end: "06:30",
      name: "Wake up",
      type: "routine_block",
      monitored: false,
    });
    clock = new Date("2026-12-15T23:05:00Z");
    const [b] = await day();
    expect(b!.occurrence).toMatchObject({
      id: `wake:${DATE}`,
      state: "in_progress",
      routine: {
        routineId: "wake",
        checkinKind: "wake_photo",
        reminderAt: "2026-12-15T23:00:00.000Z",
      },
    });
    wakeStore.put({
      challengeId: "c1",
      userId: "u1",
      wakeAt: "2026-12-15T23:00:00.000Z",
      sentAt: "2026-12-15T23:00:00.000Z",
      challengeKey: "k",
      windowEndsAt: "2026-12-15T23:10:00.000Z",
      state: "graded",
      receivedAt: "2026-12-15T23:04:00.000Z",
      grade: "pass",
    });
    wakeStore.putDay("u1", DATE, "c1");
    expect((await day())[0]!.occurrence).toMatchObject({ state: "done", minutesLate: 4 });
  });

  it("shows a wake-up block at track with the button check-in", async () => {
    const { row, day } = await setup({ "routine.wake.level": "track" });
    await row({
      start: "06:00",
      end: "06:30",
      name: "Wake up",
      type: "routine_block",
      monitored: false,
    });
    clock = new Date("2026-12-15T23:05:00Z");
    expect((await day())[0]!.occurrence.routine).toMatchObject({ checkinKind: "button" });
  });

  it("shows a bedtime block: no check-in, reminder one lead before the start", async () => {
    const { row, day } = await setup({ "routine.bedtime_lead_minutes": 20 });
    await row({
      start: "23:00",
      end: "23:50",
      name: "Bed",
      type: "routine_block",
      monitored: false,
    });
    const [b] = await day();
    expect(b!.occurrence.routine).toEqual({
      routineId: "sleep",
      checkinKind: "none",
      reminderAt: "2026-12-16T15:40:00.000Z",
    });
    clock = new Date("2026-12-16T17:00:00Z");
    expect((await day())[0]!.occurrence.state).toBe("done");
  });

  it("puts the bedtime reminder at the start of the block when the lead is 0", async () => {
    const { row, day } = await setup({ "routine.bedtime_lead_minutes": 0 });
    await row({
      start: "23:00",
      end: "23:50",
      name: "Bed",
      type: "routine_block",
      monitored: false,
    });
    const [b] = await day();
    expect(b!.occurrence.routine?.reminderAt).toBe("2026-12-16T16:00:00.000Z");
  });

  it("puts the bedtime reminder on the previous day after midnight", async () => {
    const { row, day } = await setup({
      "routine.sleep.start": "00:10",
      "routine.bedtime_lead_minutes": 15,
    });
    await row({
      start: "00:10",
      end: "00:50",
      name: "Bed",
      type: "routine_block",
      monitored: false,
    });
    const [b] = await day();
    // 00:10 local on the 16th is 17:10Z on the 15th; the reminder is 15 minutes earlier.
    expect(b!.occurrence.routine?.reminderAt).toBe("2026-12-15T16:55:00.000Z");
  });

  it("gives no routine when the routine is off", async () => {
    const { row, day } = await setup({ "routine.meals.level": "off" });
    await row({
      start: "12:00",
      end: "12:45",
      name: "Lunch",
      type: "routine_block",
      monitored: false,
    });
    const [b] = await day();
    expect(b!.occurrence.routine).toBeNull();
    expect(b!.occurrence.id).toBeNull();
  });

  it("marks a routine that asks for a check-in as missed after the end", async () => {
    const { row, day } = await setup({ "routine.meals.level": "track" });
    await row({
      start: "12:00",
      end: "12:45",
      name: "Lunch",
      type: "routine_block",
      monitored: false,
    });
    clock = new Date("2026-12-16T06:00:00Z");
    expect((await day())[0]!.occurrence).toMatchObject({ state: "missed", minutesLate: null });
  });

  it("gives a task row with no plan task a null id and the clock state", async () => {
    const { row, day } = await setup();
    await row({});
    expect((await day())[0]!.occurrence).toMatchObject({ id: null, state: "upcoming" });
  });

  it("joins by window, preferring the title, and ignores a task with another window", async () => {
    const { row, task, day } = await setup();
    await row({});
    await task({ title: "Other" });
    const mine = await task({ title: "Deep work" });
    expect((await day())[0]!.occurrence.id).toBe(mine.id);
    const lone = await setup();
    await lone.row({});
    await lone.task({ window: { start: "09:00", end: "09:30" } });
    expect((await lone.day())[0]!.occurrence.id).toBeNull();
  });

  it("judges finished early by the latest session, not an earlier early stop", async () => {
    const { app, post, row, task, day } = await setup();
    await row({});
    const t = await task();
    clock = new Date("2026-12-16T02:00:00Z");
    const first = (await post("/sessions/start", { taskId: t.id, durationMinutes: 20 })).json();
    clock = new Date("2026-12-16T02:05:00Z");
    await post(`/sessions/${first.data.session.id}/stop`, {});
    await post("/sessions/start", { taskId: t.id, durationMinutes: 20 });
    clock = new Date("2026-12-16T02:30:00Z");
    await app.runSessionJob(clock);
    await post("/tasks/complete", { taskId: t.id });
    expect((await day())[0]!.occurrence.state).toBe("done");
  });
});
