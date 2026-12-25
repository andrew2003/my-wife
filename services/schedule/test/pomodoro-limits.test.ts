import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, type ScheduleDeps } from "../src/index";

/** Very long pomodoro and break settings stay inside what a session can hold (#1789). */
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MINUTE_MS = 60_000;
const HUGE = Number.MAX_SAFE_INTEGER;
const START = Date.parse("2026-11-23T02:00:00.000Z");

async function setup(settings: Record<string, unknown>, deps: ScheduleDeps = {}) {
  let current = new Date(START);
  const app = await createApp(config, {
    ...deps,
    now: () => current,
    publish: () => undefined,
    readSettings: async () => settings,
  });
  const post = (url: string, payload?: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers: H, ...(payload ? { payload } : {}) });
  const get = (url: string) => app.inject({ method: "GET", url, headers: H });
  const created = await post("/tasks", {
    title: "Write report",
    day: "2026-11-23",
    kind: "desk",
    estimatedMinutes: 600,
    window: { start: "09:00", end: "19:00" },
    monitoringProfile: "none",
  });
  const taskId = created.json().data.task.id as string;
  const start = () => post("/sessions/start", { taskId });
  const setNow = (ms: number) => void (current = new Date(ms));
  return { app, post, get, start, setNow };
}

describe("pomodoro count with a work length above the session maximum", () => {
  it.each([
    { work: 500, max: undefined, minutes: 240, count: 3 },
    { work: HUGE, max: undefined, minutes: 240, count: 3 },
    { work: 500, max: 100, minutes: 100, count: 6 },
    { work: 200, max: undefined, minutes: 200, count: 3 },
  ])(
    "work $work, maximum $max: $count pomodoros of $minutes minutes",
    async ({ work, max, minutes, count }) => {
      const s = await setup({ "schedule.pomodoro_work_minutes": work }, { sessionMaxMinutes: max });
      const res = await s.start();
      expect(res.json().data.session).toMatchObject({
        durationMinutes: minutes,
        pomodoroCount: count,
      });
    },
  );

  it("shows the same count on the day's block", async () => {
    const s = await setup({ "schedule.pomodoro_work_minutes": 500 });
    await s.post("/timetable-rows", {
      name: "Write report",
      type: "task",
      monitored: false,
      start: "09:00",
      end: "19:00",
      repeatDays: ["monday"],
    });
    const res = await s.get("/timetable-rows/day/2026-11-23");
    const block = res.json().data.blocks.find((b: { name: string }) => b.name === "Write report");
    expect(block.occurrence.pomodoroCount).toBe(3);
  });
});

describe("very large break settings", () => {
  it.each(["schedule.pomodoro_break_minutes", "schedule.pomodoro_long_break_minutes"])(
    "serves a finished session with a huge %s",
    async (key) => {
      const s = await setup({
        [key]: HUGE,
        "schedule.pomodoro_long_break_every": key.includes("long") ? 1 : 4,
      });
      const id = (await s.start()).json().data.session.id as string;
      s.setNow(START + 25 * MINUTE_MS);

      const res = await s.get(`/sessions/${id}`);

      expect(res.statusCode).toBe(200);
      expect(res.json().data.session.break.endsAt).toBe(
        new Date(START + (25 + 1440) * MINUTE_MS).toISOString(),
      );
    },
  );

  it("pauses with a huge monitor.break_max_minutes", async () => {
    const s = await setup({ "monitor.break_max_minutes": HUGE });
    const id = (await s.start()).json().data.session.id as string;

    const res = await s.post(`/sessions/${id}/pause`);

    expect(res.statusCode).toBe(200);
    expect(res.json().data.session.pause.endsAt).toBe(
      new Date(START + 1440 * MINUTE_MS).toISOString(),
    );
  });
});
