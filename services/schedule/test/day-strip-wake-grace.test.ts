/** The day strip judges a routine block with the routine's own grace, not the focus late-start grace (#1562). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { DaysResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Tuesday 2026-11-24, wake 06:00 local (UTC+7).
const DATE = "2026-11-24";
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);
const CHALLENGE_ID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";

async function setup(settings: Record<string, unknown>) {
  let now = at(-24 * 60);
  const app = await createApp(config, {
    now: () => now,
    publish: () => {},
    readSettings: async () => ({ "routine.wake_photo_window_minutes": 45, ...settings }),
    generateWakeChallenge: async () => ({
      challengeId: CHALLENGE_ID,
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async () => {},
    sendReply: async () => {},
  });
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: H, payload });
  await app.inject({ method: "GET", url: "/routines", headers: H });
  await post("/weeks", { firstDay: "2026-11-23" });
  return {
    post,
    setNow: (minutes: number) => (now = at(minutes)),
    row: (start: string, end: string) =>
      post("/timetable-rows", {
        start,
        end,
        name: "Routine",
        type: "routine_block",
        monitored: false,
        repeatDays: ["tuesday"],
      }),
    weekMark: async () => {
      const res = await app.inject({ method: "GET", url: "/routines", headers: H });
      const card = res.json().data.routines.find((r: { id: string }) => r.id === "wake");
      return card.week.find((d: { date: string }) => d.date === DATE).mark as string;
    },
    sendChallenge: async () => {
      now = at(0);
      expect((await post("/jobs/wake", {})).statusCode).toBe(200);
    },
    photo: async (minutes: number, grade: "pass" | "fail" = "pass") => {
      now = at(minutes);
      await post("/wake/photos", { challengeId: CHALLENGE_ID, sentAt: now.toISOString() });
      await post("/events/photo-graded", {
        id: "graded-1",
        type: "ai.photo_graded",
        occurredAt: now.toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: CHALLENGE_ID, grade, gradedAt: now.toISOString() },
      });
    },
    day: async () => {
      const res = await app.inject({
        method: "GET",
        url: `/timetable-rows/days?from=${DATE}&to=${DATE}`,
        headers: H,
      });
      expect(res.statusCode).toBe(200);
      expect(DaysResponseSchema.safeParse(res.json()).success).toBe(true);
      const day = res.json().data.days[0];
      expect(day.blocks[0]).not.toHaveProperty("late");
      return { outcome: day.outcome as string, block: day.blocks[0].occurrence };
    },
  };
}

const wake = (grace: number) => ({
  "routine.wake.level": "commit",
  "routine.commit.wake": { grace_minutes: grace },
});

describe("day strip: wake block", () => {
  it("does not mark the day late for a photo 20 minutes after start with a 30 minute grace", async () => {
    const t = await setup(wake(30));
    await t.row("06:00", "06:15");
    await t.sendChallenge();
    await t.photo(20);
    const d = await t.day();
    expect(d.block).toMatchObject({ state: "done", minutesLate: 20 });
    expect(d.outcome).toBe("all_done");
  });

  it("marks the day late for a photo past the wake grace", async () => {
    const t = await setup(wake(10));
    await t.row("06:00", "06:15");
    await t.sendChallenge();
    await t.photo(20);
    expect((await t.day()).outcome).toBe("something_late");
  });

  it("marks the day late for a rejected photo", async () => {
    const t = await setup(wake(30));
    await t.row("06:00", "06:15");
    await t.sendChallenge();
    await t.photo(2, "fail");
    expect((await t.day()).outcome).toBe("something_late");
  });

  it("waits for the grace after the block ended before marking it late", async () => {
    const t = await setup(wake(30));
    await t.row("06:00", "06:15");
    await t.sendChallenge();
    t.setNow(20);
    expect((await t.day()).outcome).toBe("in_progress");
    t.setNow(31);
    expect((await t.day()).outcome).toBe("something_late");
  });

  it("judges an I-am-up button check-in with the wake grace", async () => {
    const t = await setup({
      "routine.wake.level": "track",
      "routine.commit.wake": { grace_minutes: 30 },
    });
    await t.row("06:00", "06:15");
    await t.sendChallenge();
    t.setNow(20);
    expect((await t.post("/wake/up", { day: DATE })).statusCode).toBe(200);
    const d = await t.day();
    expect(d.block).toMatchObject({ state: "done", routine: { checkinKind: "button" } });
    expect(d.outcome).toBe("all_done");
  });
});

describe("day strip and week strip: wake morning with nothing sent", () => {
  it.each(["commit", "track"])("agree at the %s level: neither marks it late", async (level) => {
    const t = await setup({
      "routine.wake.level": level,
      "routine.commit.wake": { grace_minutes: 30 },
    });
    await t.row("06:00", "06:15");
    t.setNow(120);
    expect(await t.weekMark()).toBe("none");
    const d = await t.day();
    expect(d.block).toMatchObject({ state: "done", minutesLate: null });
    expect(d.outcome).toBe("all_done");
  });
});

describe("day strip and week strip: wake check-in with nothing sent", () => {
  it.each([
    ["commit with the button method", "commit", "button"],
    ["track", "track", "photo_challenge"],
  ])("agree on a check-in two hours late: %s", async (_n, level, method) => {
    const t = await setup({
      "routine.wake.level": level,
      "routine.commit.wake": { method, grace_minutes: 30 },
    });
    await t.row("06:00", "06:15");
    t.setNow(120);
    expect((await t.post("/routines/checkins", { routineId: "wake" })).statusCode).toBe(200);
    expect(await t.weekMark()).toBe("none");
    const d = await t.day();
    expect(d.block).toMatchObject({ state: "done", minutesLate: null });
    expect(d.outcome).toBe("all_done");
  });
});

describe("day strip: meal block", () => {
  const meal = {
    "routine.breakfast.level": "commit",
    "routine.commit.breakfast": { method: "button", grace_minutes: 15 },
    "routine.meal.breakfast_window": { from: "07:00", to: "08:00" },
  };

  it("does not mark the day late for a check-in inside the meal window", async () => {
    const t = await setup(meal);
    await t.row("07:00", "08:00");
    t.setNow(80);
    const res = await t.post("/routines/checkins", { routineId: "breakfast" });
    expect(res.statusCode).toBe(200);
    expect((await t.day()).outcome).toBe("all_done");
  });

  it("marks the day late for a check-in past the window and grace", async () => {
    const t = await setup(meal);
    await t.row("07:00", "08:00");
    t.setNow(136);
    await t.post("/routines/checkins", { routineId: "breakfast" });
    expect((await t.day()).outcome).toBe("something_late");
  });
});
