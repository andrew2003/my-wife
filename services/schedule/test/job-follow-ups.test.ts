import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, type ScheduleDeps } from "../src/app";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const ZONE = "Asia/Ho_Chi_Minh";

/** A local time of the user (UTC+7). Monday is 2026-12-21. */
const local = (day: number, hhmm: string) => new Date(`2026-12-${day}T${hhmm}:00+07:00`);

async function setup(start: Date, extra: ScheduleDeps = {}) {
  const clock = { now: start };
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => clock.now,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({ "calendar.time_zone": ZONE }),
    ...extra,
  });
  const call = async (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
  const ofType = (type: string) => events.filter((e) => e.type === type);
  const level = async (routineId: string, to: string) => {
    const res = await call("POST", "/routines/level-changes", { routineId, from: "track", to });
    expect(res.statusCode).toBe(200);
  };
  const mark = async (routineId: string, day: number) => {
    const routines = (await call("GET", "/routines")).json().data.routines as Array<{
      id: string;
      week: Array<{ date: string; mark: string }>;
    }>;
    return routines.find((r) => r.id === routineId)!.week.find((w) => w.date === `2026-12-${day}`)!
      .mark;
  };
  return { app, clock, events, call, ofType, level, mark };
}

describe("week strip after a raise to commit", () => {
  // Lunch is at track from Monday morning; its window ends at 13:30 and the grace follows.
  it.each([
    { name: "before the window", raise: local(22, "09:00"), day: 22, expected: "late" },
    {
      name: "after the window, inside the grace",
      raise: local(22, "13:35"),
      day: 22,
      expected: "none",
    },
    { name: "after the window", raise: local(22, "15:00"), day: 22, expected: "none" },
    { name: "the next day", raise: local(23, "09:00"), day: 22, expected: "late" },
  ])("raised $name: day $day is $expected", async ({ raise, day, expected }) => {
    const ctx = await setup(local(21, "08:00"));
    await ctx.call("GET", "/routines");
    ctx.clock.now = raise;
    await ctx.level("lunch", "commit");
    ctx.clock.now = local(23, "20:00");
    expect(await ctx.mark("lunch", day)).toBe(expected);
  });

  it("keeps a late check-in late", async () => {
    const ctx = await setup(local(21, "08:00"));
    await ctx.call("GET", "/routines");
    ctx.clock.now = local(22, "14:30");
    await ctx.call("POST", "/routines/checkins", { routineId: "lunch" });
    ctx.clock.now = local(22, "15:00");
    await ctx.level("lunch", "commit");
    expect(await ctx.mark("lunch", 22)).toBe("late");
  });
});

describe("week strip when check-ins are not held (restart)", () => {
  it.each([
    { name: "held since before the day", since: local(20, "00:00"), expected: "late" },
    { name: "held only from midday", since: local(22, "14:00"), expected: "none" },
    { name: "held from the next day", since: local(23, "07:00"), expected: "none" },
  ])("$name: the unchecked day is $expected", async ({ since, expected }) => {
    const ctx = await setup(local(21, "08:00"), { checkinsHeldSince: since });
    await ctx.call("GET", "/routines");
    ctx.clock.now = local(23, "20:00");
    expect(await ctx.mark("lunch", 22)).toBe(expected);
  });
});

describe("a sleep routine raised to commit around bedtime", () => {
  // Bedtime 23:00; the default grace ends later the same evening.
  async function night(raise: Date) {
    const ctx = await setup(local(21, "08:00"));
    await ctx.call("GET", "/routines");
    ctx.clock.now = raise;
    await ctx.level("sleep", "commit");
    for (let m = 0; m <= 90; m += 4) {
      const at = new Date(local(22, "22:55").getTime() + m * 60_000);
      if (at < raise) continue;
      ctx.clock.now = at;
      await ctx.call("POST", "/sleep/activity", { at: at.toISOString() });
    }
    return ctx.ofType("routine.late_detected");
  }

  it.each([
    { name: "before bedtime", raise: local(22, "22:00"), faults: 1 },
    { name: "just after bedtime, inside the grace", raise: local(22, "23:01"), faults: 0 },
    { name: "after the deadline", raise: local(22, "23:40"), faults: 0 },
  ])("raised $name records $faults bedtime_missed", async ({ raise, faults }) => {
    expect(await night(raise)).toHaveLength(faults);
  });
});

describe("identity unreachable", () => {
  const down = () => {
    const identity = { up: true };
    const readJobSettings = async () => {
      if (!identity.up) throw new Error("schedule.settings_unavailable");
      return { "calendar.time_zone": ZONE };
    };
    return { identity, readJobSettings };
  };

  it("does not move a task on default settings", async () => {
    const { identity, readJobSettings } = down();
    const rule = { "calendar.time_zone": ZONE, "schedule.carry_over_rule": "ask" };
    const ctx = await setup(local(21, "08:00"), {
      readSettings: async () => (identity.up ? rule : {}),
      readJobSettings: async () => {
        await readJobSettings();
        return rule;
      },
    });
    await ctx.call("POST", "/tasks", {
      title: "Write report",
      day: "2026-12-21",
      kind: "desk",
      estimatedMinutes: 30,
      monitoringProfile: "none",
    });
    ctx.clock.now = local(22, "08:00");
    await ctx.app.runDayEndJob(ctx.clock.now);
    const q = ctx.ofType("ask.carry_over")[0]!.payload as {
      questionId: string;
      subjectRef: string;
    };
    const answer = () =>
      ctx.call("POST", "/tasks/carry-over-answer", {
        taskId: q.subjectRef.replace("task:", ""),
        questionId: q.questionId,
        value: "roll_forward",
      });

    identity.up = false;
    const refused = await answer();
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error.code).toBe("schedule.settings_unavailable");
    expect(ctx.ofType("task.carried")).toHaveLength(0);

    identity.up = true;
    expect((await answer()).statusCode).toBe(200);
    expect(ctx.ofType("task.carried")).toHaveLength(1);
  });

  it("holds a photo grade until the settings can be read", async () => {
    const { identity, readJobSettings } = down();
    const commit = { "calendar.time_zone": ZONE, "routine.wake.level": "commit" };
    const replies: string[] = [];
    let challengeId = "";
    const ctx = await setup(local(21, "05:00"), {
      readSettings: async () => (identity.up ? commit : {}),
      readJobSettings: async () => {
        await readJobSettings();
        return commit;
      },
      sendPhotoRequest: async (_u, _m, id) => void (challengeId = id),
      sendReply: async (_u, m) => void replies.push(m.key),
    });
    await ctx.call("POST", "/weeks", { firstDay: "2026-12-21" });
    ctx.clock.now = local(21, "06:00");
    await ctx.app.runWakeJob(ctx.clock.now);
    ctx.clock.now = local(21, "06:02");
    await ctx.call("POST", "/wake/photos", { challengeId, sentAt: ctx.clock.now.toISOString() });

    identity.up = false;
    const graded = {
      id: "g1",
      type: "ai.photo_graded",
      occurredAt: ctx.clock.now.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { challengeId, grade: "pass", gradedAt: ctx.clock.now.toISOString() },
    } as EventEnvelope;
    await ctx.app.onPhotoGraded(graded);
    const refused = await ctx.call("POST", "/events/photo-graded", graded);
    expect(refused.statusCode).toBe(500);
    await ctx.app.runWakeJob(ctx.clock.now);
    expect(ctx.ofType("routine.wake_graded")).toHaveLength(0);
    expect(replies).toEqual([]);

    identity.up = true;
    ctx.clock.now = local(21, "06:05");
    await ctx.app.runWakeJob(ctx.clock.now);
    expect(ctx.ofType("routine.wake_graded")).toHaveLength(1);
    expect(replies).toEqual(["routine.wake_recorded_late"]);
    await ctx.app.runWakeJob(ctx.clock.now);
    expect(ctx.ofType("routine.wake_graded")).toHaveLength(1);
  });
});

describe("a second approved week with the same first day", () => {
  const create = async (ctx: Awaited<ReturnType<typeof setup>>, firstDay: string) =>
    (await ctx.call("POST", "/weeks", { firstDay })).json().data.week.id as string;
  const approve = (ctx: Awaited<ReturnType<typeof setup>>, id: string) =>
    ctx.call("POST", `/weeks/${id}/approve`, {});

  it.each([
    { name: "the same first day", second: "2026-12-21", status: 409, planned: 1 },
    { name: "the following week", second: "2026-12-28", status: 200, planned: 2 },
  ])("$name answers $status", async ({ second, status, planned }) => {
    const ctx = await setup(local(21, "08:00"));
    const first = await create(ctx, "2026-12-21");
    const other = await create(ctx, second);
    expect((await approve(ctx, first)).statusCode).toBe(200);
    const res = await approve(ctx, other);
    expect(res.statusCode).toBe(status);
    if (status === 409) expect(res.json().error.code).toBe("schedule.week_already_approved");
    expect(ctx.ofType("week.planned")).toHaveLength(planned);
  });

  it("is refused while the first approval is still being published", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const ctx = await setup(local(21, "08:00"), { publish: () => held });
    const first = await create(ctx, "2026-12-21");
    const other = await create(ctx, "2026-12-21");
    const a = approve(ctx, first);
    const b = approve(ctx, other);
    expect((await b).statusCode).toBe(409);
    release();
    expect((await a).statusCode).toBe(200);
  });

  it("stays refused after the week closed", async () => {
    const ctx = await setup(local(21, "08:00"));
    await approve(ctx, await create(ctx, "2026-12-21"));
    ctx.clock.now = local(29, "08:00");
    await ctx.call("POST", "/jobs/week-boundary");
    expect((await approve(ctx, await create(ctx, "2026-12-21"))).statusCode).toBe(409);
  });
});
