import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, type ScheduleDeps } from "../src/app";
import { createMemoryPlanStore } from "../src/plan";
import { createMemoryRoutineStore } from "../src/routines";
import { startScheduledJobs } from "../src/scheduler";
import { createMemorySessionStore } from "../src/sessions";
import { createMemorySleepStore } from "../src/sleep";
import { createMemoryWakeStore } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Monday 2026-12-21, user zone UTC+7.
const at = (iso: string) => new Date(iso);

const SETTINGS_VALUES: Record<string, unknown> = {
  "calendar.time_zone": "Asia/Ho_Chi_Minh",
  "routine.sleep.start": "23:00",
  "routine.bedtime_lead_minutes": 30,
  "routine.wake.time": "06:00",
  "routine.meal.lunch_window": { from: "12:00", to: "13:00", durationMinutes: 30 },
  "schedule.carry_over_rule": "roll_forward",
};

let stops: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.useRealTimers();
});

async function setup(extra: ScheduleDeps = {}, settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({ ...SETTINGS_VALUES, ...settings }),
    ...extra,
  });
  const post = async (url: string, payload: object) =>
    (await app.inject({ method: "POST", url, headers: H, payload })).json();
  const start = () => void stops.push(startScheduledJobs(app));
  const ofType = (type: string) => events.filter((e) => e.type === type);
  return { app, events, post, start, ofType };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const week = (ctx: Ctx, firstDay = "2026-12-21") => ctx.post("/weeks", { firstDay });
const approvedWeek = async (ctx: Ctx) =>
  ctx.post(`/weeks/${(await week(ctx)).data.week.id}/approve`, {});
const task = async (ctx: Ctx, day: string) =>
  (
    await ctx.post("/tasks", {
      title: "Write report",
      day,
      kind: "desk",
      estimatedMinutes: 30,
      monitoringProfile: "none",
    })
  ).data.task.id as string;

const reminders = (ctx: Ctx, routine: string) =>
  ctx.ofType("routine.reminder_due").filter((e) => JSON.stringify(e.payload).includes(routine));

/** `from` is just before the due time; `span` passes it. */
const CASES: Array<{
  job: string;
  from: string;
  span: number;
  arrange: (ctx: Ctx) => Promise<unknown>;
  count: (ctx: Ctx) => number;
}> = [
  {
    job: "bedtime reminder",
    from: "2026-12-21T15:29:00Z",
    span: 10 * MINUTE,
    arrange: (c) => week(c),
    count: (c) => reminders(c, "bedtime").length,
  },
  {
    job: "meal reminder",
    from: "2026-12-21T04:59:00Z",
    span: 10 * MINUTE,
    arrange: (c) => week(c),
    count: (c) => reminders(c, "meal_reminder.lunch").length,
  },
  {
    job: "wake challenge",
    from: "2026-12-20T22:59:00Z",
    span: 5 * MINUTE,
    arrange: (c) => week(c),
    count: (c) => c.ofType("routine.wake_challenge_sent").length,
  },
  {
    job: "day-end carry-over",
    // 23:59 local on Monday.
    from: "2026-12-21T16:59:00Z",
    span: 5 * MINUTE,
    arrange: (c) => task(c, "2026-12-21"),
    count: (c) => c.ofType("task.carried").length,
  },
  {
    job: "week close",
    from: "2026-12-27T23:59:00Z",
    span: 5 * MINUTE,
    arrange: (c) => approvedWeek(c),
    count: (c) => c.ofType("week.closed").length,
  },
  {
    job: "session end",
    from: "2026-12-21T02:00:00Z",
    span: 30 * MINUTE,
    arrange: async (c) =>
      c.post("/sessions/start", { taskId: await task(c, "2026-12-21"), durationMinutes: 25 }),
    count: (c) => c.ofType("session.ended").length,
  },
  {
    job: "special mode end",
    // 23:59 local on the last covered day.
    from: "2026-12-21T16:59:00Z",
    span: 5 * MINUTE,
    arrange: (c) =>
      c.post("/special-modes", { kind: "travel", fromDay: "2026-12-21", toDay: "2026-12-21" }),
    count: (c) => c.ofType("special_mode.ended").length,
  },
];

describe("jobs run on their own once started", () => {
  it.each(CASES)("$job", async ({ from, span, arrange, count }) => {
    vi.setSystemTime(at(from));
    const ctx = await setup();
    await arrange(ctx);
    expect(count(ctx)).toBe(0);
    ctx.start();
    await vi.advanceTimersByTimeAsync(span);
    expect(count(ctx)).toBe(1);
    // Later ticks of the same due time add nothing.
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(count(ctx)).toBe(1);
  });

  it("announces the weekly review at the review time, once", async () => {
    vi.setSystemTime(at("2026-12-27T23:59:00Z"));
    const ctx = await setup();
    await approvedWeek(ctx);
    ctx.start();
    await vi.advanceTimersByTimeAsync(2 * DAY);
    expect(ctx.ofType("review.ready")).toHaveLength(1);
  });

  it("publishes late-task action items", async () => {
    vi.setSystemTime(at("2026-12-21T02:00:00Z"));
    const publishActionItems = vi.fn(async () => undefined);
    const ctx = await setup({ publishActionItems });
    await task(ctx, "2026-12-21");
    publishActionItems.mockClear();
    ctx.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(publishActionItems).toHaveBeenCalled();
  });

  it("proposes a lower routine level with the weekly review, not on every tick", async () => {
    vi.setSystemTime(at("2026-12-27T23:00:00Z"));
    const ctx = await setup({}, { "routine.habit_stable_days": 3 });
    await approvedWeek(ctx);
    for (const date of ["2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"]) {
      await ctx.post("/routines/habit-days", { routineId: "sleep", date, regular: true });
    }
    ctx.start();
    // Monday morning: the streak is stable, but the review is not due yet.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(ctx.ofType("ask.routine_checkin")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(ctx.ofType("review.ready")).toHaveLength(1);
    expect(ctx.ofType("ask.routine_checkin")).toHaveLength(1);
  });

  it("starts nothing by itself: the dev runner and tests keep driving the jobs", async () => {
    vi.setSystemTime(at("2026-12-21T15:29:00Z"));
    const ctx = await setup();
    await week(ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops every timer", async () => {
    const ctx = await setup();
    const stop = startScheduledJobs(ctx.app);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a job run twice for the same due time", () => {
  const slow = () => {
    const events: EventEnvelope[] = [];
    const publish = async (e: EventEnvelope) => {
      await new Promise((resolve) => setImmediate(resolve));
      events.push(e);
    };
    return { events, publish };
  };

  it.each([
    ["sleep", "/jobs/sleep", "2026-12-21T15:30:00Z", "routine.reminder_due"],
    ["routines", "/jobs/routines", "2026-12-21T05:00:00Z", "routine.reminder_due"],
    ["wake", "/jobs/wake", "2026-12-20T23:00:00Z", "routine.wake_challenge_sent"],
  ])("%s: overlapping runs send once", async (_name, url, time, type) => {
    vi.setSystemTime(at(time));
    const bus = slow();
    const ctx = await setup({ publish: bus.publish });
    await week(ctx);
    await Promise.all([ctx.post(url, {}), ctx.post(url, {}), ctx.post(url, {})]);
    expect(bus.events.filter((e) => e.type === type)).toHaveLength(1);
  });

  it("web activity during the sleep job sends the bedtime reminder once", async () => {
    vi.setSystemTime(at("2026-12-21T15:30:00Z"));
    const bus = slow();
    const ctx = await setup({ publish: bus.publish });
    await week(ctx);
    await Promise.all([ctx.app.runSleepJob(new Date()), ctx.post("/sleep/activity", {})]);
    expect(bus.events.filter((e) => e.type === "routine.reminder_due")).toHaveLength(1);
  });

  it("sends and records nothing again after a restart over the same stores", async () => {
    vi.setSystemTime(at("2026-12-21T15:30:00Z"));
    const stores: ScheduleDeps = {
      planStore: createMemoryPlanStore(),
      sessionStore: createMemorySessionStore(),
      sleepStore: createMemorySleepStore(),
      wakeStore: createMemoryWakeStore(),
      routineStore: createMemoryRoutineStore(),
    };
    const before = await setup(stores);
    await week(before);
    await task(before, "2026-12-20");
    before.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(before.events.length).toBeGreaterThan(0);
    for (const stop of stops.splice(0)) stop();

    const after = await setup(stores);
    after.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(after.events).toEqual([]);
  });
});

describe("missed check-ins when check-ins are held in memory", () => {
  const commit = { "routine.meals.level": "commit", "routine.wake_grace_minutes": 10 };
  const missed = (ctx: Ctx) => ctx.ofType("routine.late_detected");
  const lunch = (ctx: Ctx) => missed(ctx).filter((e) => e.id.includes("-lunch-")).length;

  it("does not judge a day that began before the service started", async () => {
    // 12:30 local: a lunch check-in made before this start would be lost.
    vi.setSystemTime(at("2026-12-21T05:30:00Z"));
    const ctx = await setup({ checkinsHeldSince: new Date() }, commit);
    await week(ctx);
    ctx.start();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(missed(ctx)).toHaveLength(0);
  });

  it("judges the following days", async () => {
    vi.setSystemTime(at("2026-12-21T05:30:00Z"));
    const ctx = await setup({ checkinsHeldSince: new Date() }, commit);
    await week(ctx);
    ctx.start();
    // To 14:00 local on Tuesday, past the lunch window and its grace.
    await vi.advanceTimersByTimeAsync(25 * HOUR + 30 * MINUTE);
    expect(lunch(ctx)).toBe(1);
    expect(missed(ctx).every((e) => e.id.endsWith("2026-12-22"))).toBe(true);
  });
});
