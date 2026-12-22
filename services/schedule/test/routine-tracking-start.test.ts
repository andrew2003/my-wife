import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { buildReview, createMemoryLedgerStore } from "../src/review";
import { createMemoryPlanStore } from "../src/plan";
import { createMemorySleepStore } from "../src/sleep";
import { createMemoryWakeStore, type WakeChallenge } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
/** Saturday 2026-11-28 10:00 in Asia/Ho_Chi_Minh; the week runs from Monday 23/11. */
const SATURDAY = "2026-11-28T03:00:00.000Z";

interface Card {
  id: string;
  week: { date: string; mark: string }[];
  streak: number;
}

async function setup(settings: Record<string, unknown> = {}, start = SATURDAY) {
  const wakeStore = createMemoryWakeStore();
  const sleepStore = createMemorySleepStore();
  const events: EventEnvelope[] = [];
  let clock = start;
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    now: () => new Date(clock),
    wakeStore,
    sleepStore,
  });
  const post = async (url: string, payload: object) => {
    const res = await app.inject({ method: "POST", url, headers: H, payload });
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
  const cards = async () =>
    (await app.inject({ method: "GET", url: "/routines", headers: H })).json().data
      .routines as Card[];
  const card = async (id: string) => (await cards()).find((c) => c.id === id)!;
  const marks = async (id: string) => (await card(id)).week.map((d) => d.mark);
  const create = async (level: string, time: string) =>
    (await post("/routines", { name: "Read", time, level })).routine.id as string;
  const change = (routineId: string, from: string, to: string) =>
    post("/routines/level-changes", { routineId, from, to });
  const putWake = (date: string, c: Partial<WakeChallenge> = {}) => {
    const wakeAt = new Date(Date.parse(`${date}T06:30:00+07:00`)).toISOString();
    wakeStore.put({
      challengeId: `c-${date}`,
      userId: "u1",
      wakeAt,
      sentAt: wakeAt,
      challengeKey: "k",
      windowEndsAt: new Date(Date.parse(wakeAt) + 30 * 60_000).toISOString(),
      state: "sent",
      receivedAt: null,
      grade: null,
      ...c,
    });
    wakeStore.putDay("u1", date, `c-${date}`);
  };
  const faults = () => events.filter((e) => e.type === "routine.late_detected");
  return {
    app,
    sleepStore,
    post,
    card,
    marks,
    create,
    change,
    putWake,
    faults,
    setNow: (i: string) => void (clock = i),
  };
}

const NONE = Array(7).fill("none");
const WEEK_DAYS = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"];

describe("a routine created today at track or commit", () => {
  it.each(["track", "commit"])("at %s shows no earlier day of the week", async (level) => {
    const { create, card } = await setup();
    const c = await card(await create(level, "07:00"));
    // Today's time had passed before the routine existed, so today is not late either.
    expect(c.week.map((d) => d.mark)).toEqual(NONE);
    expect(c.streak).toBe(0);
  });

  it("judges today when its deadline comes after the creation, and the days after", async () => {
    const { create, marks, setNow } = await setup();
    const id = await create("track", "20:00");
    expect(await marks(id)).toEqual(NONE);
    setNow("2026-11-29T16:00:00.000Z"); // Sunday 23:00 local.
    expect(await marks(id)).toEqual([...Array(5).fill("none"), "late", "late"]);
  });
});

describe("a routine raised from off or remind today", () => {
  it.each([
    ["remind", "track"],
    ["remind", "commit"],
    ["off", "track"],
    ["off", "commit"],
  ])("from %s to %s shows no day before the change", async (from, to) => {
    const { change, card } = await setup({ "routine.meals.level": from });
    await change("lunch", from, to);
    const c = await card("lunch");
    expect(c.week.map((d) => d.mark)).toEqual(NONE);
    expect(c.streak).toBe(0);
  });

  it("forgets the days tracked before a spell at remind", async () => {
    const { change, marks, setNow } = await setup({}, "2026-11-23T01:00:00.000Z");
    await change("lunch", "track", "remind");
    setNow(SATURDAY);
    await change("lunch", "remind", "track");
    expect(await marks("lunch")).toEqual(NONE);
  });

  it("keeps the tracked days when moving between track and commit", async () => {
    const { create, change, marks, setNow } = await setup({}, "2026-11-23T01:00:00.000Z");
    const id = await create("track", "20:00");
    setNow(SATURDAY);
    await change(id, "track", "commit");
    expect(await marks(id)).toEqual([...Array(5).fill("late"), "none", "none"]);
  });

  it("hides the unanswered wake challenges sent while at remind", async () => {
    const { change, putWake, marks } = await setup({ "routine.wake.level": "remind" });
    for (const d of [...WEEK_DAYS, "2026-11-28"]) putWake(d);
    await change("wake", "remind", "commit");
    expect(await marks("wake")).toEqual(NONE);
  });

  it("hides the nights before bedtime was tracked", async () => {
    const { change, sleepStore, marks } = await setup({ "routine.sleep.level": "remind" });
    for (const nightDate of WEEK_DAYS) {
      sleepStore.put({
        userId: "u1",
        nightDate,
        state: "sleeping",
        bedtimeAt: `${nightDate}T16:00:00.000Z`,
        remindedAt: null,
      });
    }
    await change("sleep", "remind", "track");
    expect(await marks("sleep")).toEqual(NONE);
  });
});

describe("no fault for a deadline that passed before the commitment", () => {
  it.each(["remind", "track"])("meal raised from %s after its window", async (from) => {
    const { change, post, faults } = await setup(
      { "routine.meals.level": from },
      "2026-11-28T08:00:00.000Z", // Saturday 15:00, lunch ended 13:30.
    );
    await change("lunch", from, "commit");
    await post("/routines/checkins", { routineId: "lunch" });
    expect(faults()).toEqual([]);
  });

  it("still faults a meal missed after the commitment", async () => {
    const { change, post, faults } = await setup(
      { "routine.meals.level": "remind" },
      "2026-11-28T01:00:00.000Z",
    );
    await change("lunch", "remind", "commit");
    await post("/routines/checkins", { routineId: "dinner" });
    await post("/routines/checkins", { routineId: "lunch" });
    expect(faults()).toEqual([]);
    const late = await setup({ "routine.meals.level": "remind" }, "2026-11-28T01:00:00.000Z");
    await late.change("lunch", "remind", "commit");
    late.setNow("2026-11-28T08:00:00.000Z");
    await late.post("/routines/checkins", { routineId: "lunch" });
    expect(late.faults()).toHaveLength(1);
  });

  it.each([
    ["2026-11-28T03:00:00.000Z", 0],
    ["2026-11-27T23:00:00.000Z", 1],
  ])("wake committed at %s gives %i faults for a late photo", async (raisedAt, count) => {
    const { change, post, putWake, faults } = await setup(
      { "routine.wake.level": "remind" },
      raisedAt,
    );
    putWake("2026-11-28", {
      state: "received",
      receivedAt: "2026-11-28T03:05:00.000Z",
      windowEndsAt: "2026-11-28T04:00:00.000Z",
    });
    await change("wake", "remind", "commit");
    await post("/events/photo-graded", {
      id: "e1",
      type: "ai.photo_graded",
      occurredAt: SATURDAY,
      userId: "u1",
      schemaVersion: 1,
      payload: { challengeId: "c-2026-11-28", grade: "pass", gradedAt: SATURDAY },
    });
    expect(faults()).toHaveLength(count);
  });

  it("bedtime raised to commit after it passed", async () => {
    const { change, post, faults } = await setup(
      { "routine.sleep.level": "track", "routine.sleep.start": "23:00" },
      "2026-11-28T16:50:00.000Z", // Saturday 23:50.
    );
    await change("sleep", "track", "commit");
    await post("/sleep/activity", { at: "2026-11-28T16:55:00.000Z" });
    expect(faults()).toEqual([]);
  });
});

describe("weekly review wake note", () => {
  const review = (wakeTrackedSince?: string) => {
    const wake = createMemoryWakeStore();
    for (const [date, receivedAt] of [
      ["2026-11-23", null],
      ["2026-11-27", "2026-11-26T23:31:00.000Z"],
    ] as const) {
      const wakeAt = new Date(Date.parse(`${date}T06:30:00+07:00`)).toISOString();
      wake.put({
        challengeId: date,
        userId: "u1",
        wakeAt,
        sentAt: wakeAt,
        challengeKey: "k",
        windowEndsAt: wakeAt,
        state: receivedAt ? "graded" : "sent",
        receivedAt,
        grade: receivedAt ? "pass" : null,
      });
      wake.putDay("u1", date, date);
    }
    return buildReview(
      createMemoryPlanStore(),
      createMemoryLedgerStore(),
      { id: "w1", userId: "u1", firstDay: "2026-11-23" } as never,
      undefined,
      undefined,
      undefined,
      {
        now: new Date(SATURDAY),
        zone: "Asia/Ho_Chi_Minh",
        wake,
        lateGraceMinutes: 5,
        wakeGraceMinutes: 15,
        ...(wakeTrackedSince ? { wakeTrackedSince } : {}),
      },
    ).notes.wentWell.map((w) => w.messageKey);
  };

  it("leaves out the wake days before wake-up was tracked", () => {
    expect(review()).not.toContain("schedule.review.well.wake_on_time");
    expect(review("2026-11-25T00:00:00.000Z")).toContain("schedule.review.well.wake_on_time");
  });
});
