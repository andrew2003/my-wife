import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTING_KEYS, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createTimetableRows } from "../src/timetable-rows";

const USER = "0190a0a0-0000-7000-8000-000000000001";
const EVERY_DAY = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const WORK_DAYS = EVERY_DAY.slice(0, 5);

const event = (over: { step?: string; skipped?: boolean; userId?: string } = {}) =>
  ({
    id: "0190a0a0-0000-7000-8000-0000000000aa",
    type: "onboarding.step_completed",
    schemaVersion: 1,
    occurredAt: "2026-12-17T01:00:00.000Z",
    userId: over.userId ?? USER,
    payload: { step: over.step ?? "qa_templates", skipped: over.skipped ?? false },
  }) as EventEnvelope;

async function setup(settings: Record<string, unknown> = {}, lang: "vi" | "en" = "en") {
  const config = loadConfig({
    SESSION_SECRET: "x".repeat(32),
    LOG_LEVEL: "silent",
    UI_LANGUAGE: lang,
  });
  const app = await createApp(config, {
    now: () => new Date("2026-12-17T01:00:00Z"),
    readSettings: async () => settings,
  });
  const headers = { "x-user-id": USER };
  const rows = async () => {
    const res = await app.inject({ method: "GET", url: "/timetable-rows", headers });
    return res.json().data.rows as Array<Record<string, any>>;
  };
  const table = async () =>
    (await rows())
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((r) => [r.start, r.end, r.name, r.type, r.displayType, r.monitored]);
  return { app, rows, table, headers };
}

describe("day template from setup answers", () => {
  it("builds the standard day template when the questions are skipped", async () => {
    const { app, table, rows } = await setup();
    await app.onOnboardingStepCompleted(event({ skipped: true }));
    expect(await table()).toEqual([
      ["06:00", "06:10", "Wake up, check-in photo", "routine_block", "routine", false],
      ["06:10", "07:30", "Hygiene, exercise, breakfast", "routine_block", "routine", false],
      ["07:30", "07:45", "Pick the top three tasks", "task", "work", false],
      ["08:00", "12:00", "Deep work in pomodoro sessions", "task", "work", true],
      ["12:00", "13:30", "Lunch and rest", "routine_block", "rest", false],
      ["13:30", "17:30", "Work", "task", "work", true],
      ["17:30", "19:30", "Exercise, dinner", "routine_block", "rest", false],
      ["19:30", "21:30", "Study or personal project", "task", "study", false],
      ["21:30", "22:00", "Reflection, close the checklist", "task", "work", false],
      ["23:00", "23:15", "Sleep", "routine_block", "routine", false],
    ]);
    for (const r of await rows()) expect(r.repeatDays).toEqual(r.monitored ? WORK_DAYS : EVERY_DAY);
  });

  it("follows the user's answers", async () => {
    const { app, table } = await setup({
      "routine.wake.time": "07:00",
      "routine.sleep.start": "23:30",
      "schedule.work_start": "09:00",
      "schedule.work_end": "18:00",
      "schedule.best_focus_start": "14:00",
      "schedule.best_focus_end": "16:00",
      "schedule.morning_pick_time": "08:15",
      "schedule.evening_reflection_time": "22:00",
    });
    await app.onOnboardingStepCompleted(event());
    expect((await table()).map((r) => [r[0], r[1], r[2], r[5]])).toEqual([
      ["07:00", "07:10", "Wake up, check-in photo", false],
      ["07:10", "08:15", "Hygiene, exercise, breakfast", false],
      ["08:15", "08:30", "Pick the top three tasks", false],
      ["09:00", "11:30", "Work", true],
      ["11:30", "13:30", "Lunch and rest", false],
      ["13:30", "14:00", "Work", true],
      ["14:00", "16:00", "Deep work in pomodoro sessions", true],
      ["16:00", "18:00", "Work", true],
      ["18:00", "20:00", "Exercise, dinner", false],
      ["20:00", "22:00", "Study or personal project", false],
      ["22:00", "22:30", "Reflection, close the checklist", false],
      ["23:30", "23:45", "Sleep", false],
    ]);
  });

  const byDefault = ["08:00-12:00 Deep work in pomodoro sessions", "13:30-17:30 Work"];
  it.each([
    ["only focus start, past the default end", { "schedule.best_focus_start": "14:00" }, byDefault],
    ["only focus end, before the default start", { "schedule.best_focus_end": "07:00" }, byDefault],
    ["only work start, past the default end", { "schedule.work_start": "19:00" }, byDefault],
    ["only work end, before the default start", { "schedule.work_end": "07:00" }, byDefault],
    [
      "only focus start",
      { "schedule.best_focus_start": "10:00" },
      ["08:00-10:00 Work", "10:00-12:00 Deep work in pomodoro sessions", "13:30-17:30 Work"],
    ],
    [
      "only focus end",
      { "schedule.best_focus_end": "10:00" },
      ["08:00-10:00 Deep work in pomodoro sessions", "10:00-11:30 Work", "13:30-17:30 Work"],
    ],
    ["only work start", { "schedule.work_start": "10:00" }, byDefault],
    [
      "only work end",
      { "schedule.work_end": "15:00" },
      ["08:00-12:00 Deep work in pomodoro sessions", "13:30-15:00 Work"],
    ],
    [
      "both work times, overnight",
      { "schedule.work_start": "22:00", "schedule.work_end": "06:00" },
      [
        "00:00-06:00 Work",
        "08:00-12:00 Deep work in pomodoro sessions",
        "22:00-23:00 Work",
        "23:15-23:59 Work",
      ],
    ],
  ])("monitors exactly the expected spans (%s)", async (_name, answers, expected) => {
    // Identity answers with effective settings: every unanswered key holds its default.
    const effective = Object.fromEntries(SETTING_KEYS.map((k) => [k, SETTINGS[k].default]));
    for (const settings of [answers, { ...effective, ...answers }]) {
      const { app, rows } = await setup(settings);
      await app.onOnboardingStepCompleted(event());
      const monitored = (await rows())
        .filter((r) => r.monitored)
        .map((r) => `${r.start}-${r.end} ${r.name}`)
        .sort();
      expect(monitored).toEqual(expected);
    }
  });

  it.each([
    ["night shift", { "schedule.work_start": "22:00", "schedule.work_end": "06:00" }],
    [
      "focus past midnight",
      { "schedule.best_focus_start": "23:00", "schedule.best_focus_end": "02:00" },
    ],
    ["sleep after midnight", { "routine.sleep.start": "00:30" }],
    ["late riser", { "routine.wake.time": "11:00" }],
    ["sleep at the end of the day", { "routine.sleep.start": "23:59" }],
    ["unreadable answers", { "routine.wake.time": "soon", "schedule.work_end": 17 }],
  ])("never produces invalid or overlapping rows (%s)", async (_name, settings) => {
    const { app, rows } = await setup(settings);
    await app.onOnboardingStepCompleted(event());
    const list = await rows();
    expect(list.length).toBeGreaterThan(5);
    for (const a of list) {
      expect(a.start < a.end).toBe(true);
      for (const b of list)
        if (a.id !== b.id && a.repeatDays.some((d: string) => b.repeatDays.includes(d)))
          expect(a.start < b.end && b.start < a.end).toBe(false);
    }
  });

  it("names the blocks in the configured language", async () => {
    const { app, rows } = await setup({}, "vi");
    await app.onOnboardingStepCompleted(event());
    expect((await rows()).map((r) => r.name)).toContain("Ăn trưa và nghỉ ngơi");
  });

  it("serves the template on a day", async () => {
    const { app, headers } = await setup();
    await app.onOnboardingStepCompleted(event());
    const res = await app.inject({
      method: "GET",
      url: "/timetable-rows/day/2026-12-18",
      headers,
    });
    expect(res.json().data.blocks).toHaveLength(10);
  });

  it("ignores the other setup steps", async () => {
    const { app, rows } = await setup();
    await app.onOnboardingStepCompleted(event({ step: "tour" }));
    expect(await rows()).toEqual([]);
  });

  it("does nothing on redelivery and keeps the user's edits and deletions", async () => {
    const { app, rows, headers } = await setup();
    await app.onOnboardingStepCompleted(event());
    const [first, second] = await rows();
    for (const r of [first!, second!])
      await app.inject({ method: "POST", url: `/timetable-rows/${r.id}/open`, headers });
    await app.inject({
      method: "PUT",
      url: `/timetable-rows/${first!.id}`,
      headers,
      payload: { ...first, name: "Mine" },
    });
    await app.inject({ method: "DELETE", url: `/timetable-rows/${second!.id}`, headers });
    const edited = await rows();
    await app.onOnboardingStepCompleted(event());
    expect(await rows()).toEqual(edited);
    expect(edited.map((r) => r.name)).toContain("Mine");
  });

  it("does not come back after the user removed every block", async () => {
    const timetableRows = createTimetableRows();
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const app = await createApp(config, { timetableRows });
    await app.onOnboardingStepCompleted(event());
    const ctx = { today: "2026-12-17", effectiveFrom: "", effectiveDate: "2026-12-18" };
    for (const r of timetableRows.list(USER, ctx)) {
      timetableRows.open(USER, r.id, ctx);
      timetableRows.remove(USER, r.id, ctx);
    }
    await app.onOnboardingStepCompleted(event());
    expect(timetableRows.list(USER, { ...ctx, today: "2026-12-18" })).toEqual([]);
  });

  it("leaves a sheet the user already filled untouched", async () => {
    const { app, rows, headers } = await setup();
    await app.inject({
      method: "POST",
      url: "/timetable-rows",
      headers,
      payload: {
        start: "10:00",
        end: "11:00",
        name: "Own block",
        type: "task",
        monitored: false,
        repeatDays: ["monday"],
      },
    });
    await app.onOnboardingStepCompleted(event());
    expect((await rows()).map((r) => r.name)).toEqual(["Own block"]);
  });

  it("builds each user's sheet separately", async () => {
    const timetableRows = createTimetableRows();
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const app = await createApp(config, { timetableRows });
    await app.onOnboardingStepCompleted(event());
    await app.onOnboardingStepCompleted(event({ userId: "other" }));
    const ctx = { today: "2026-12-17", effectiveFrom: "", effectiveDate: "2026-12-18" };
    expect(timetableRows.list("other", ctx)).toHaveLength(10);
  });
});
