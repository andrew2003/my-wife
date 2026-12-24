import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, type ScheduleDeps } from "../src/index";
import { createMemoryRoutineDefStore, type RoutineDefStore } from "../src/routine-defs";
import { createMemoryRoutineStore } from "../src/routines";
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

async function setup(
  settings: Record<string, unknown> = {},
  start = SATURDAY,
  routineDefStore?: RoutineDefStore,
  extra: ScheduleDeps = {},
) {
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
    ...(routineDefStore ? { routineDefStore } : {}),
    ...extra,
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
    wakeStore,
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

/** A report every 5 minutes from bedtime 16:00Z to 16:50Z, so the activity continues (#1474). */
async function activeSinceBedtime(post: (url: string, payload: { at: string }) => unknown) {
  for (let minute = 0; minute <= 50; minute += 5) {
    const at = `2026-11-28T16:${String(minute).padStart(2, "0")}:00.000Z`;
    await post("/sleep/activity", { at });
  }
}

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

  it("faults activity after a bedtime committed to beforehand, exactly once", async () => {
    const { change, post, faults } = await setup(
      { "routine.sleep.level": "track", "routine.sleep.start": "23:00" },
      "2026-11-28T15:00:00.000Z", // Saturday 22:00.
    );
    await change("sleep", "track", "commit");
    await activeSinceBedtime(post);
    await post("/sleep/activity", { at: "2026-11-28T16:55:00.000Z" });
    await post("/sleep/activity", { at: "2026-11-28T16:58:00.000Z" });
    expect(faults()).toHaveLength(1);
    expect(faults()[0]!.payload).toMatchObject({ faultType: "bedtime_missed" });
  });

  it("bedtime raised to commit after it passed", async () => {
    const { change, post, faults } = await setup(
      { "routine.sleep.level": "track", "routine.sleep.start": "23:00" },
      "2026-11-28T16:50:00.000Z", // Saturday 23:50.
    );
    await change("sleep", "track", "commit");
    await activeSinceBedtime(post);
    await post("/sleep/activity", { at: "2026-11-28T16:55:00.000Z" });
    expect(faults()).toEqual([]);
  });
});

/** Saturday 2026-11-28 09:35 local: the first time a new user opens the Routines screen. */
const FIRST_OPEN = "2026-11-28T02:35:00.000Z";

describe("seeded starters (#1391)", () => {
  it("marks no meal day late whose deadline passed before the first open", async () => {
    const { marks, card } = await setup({}, FIRST_OPEN);
    for (const id of ["breakfast", "lunch", "dinner"]) {
      expect(await marks(id)).toEqual(NONE);
      expect((await card(id)).streak).toBe(0);
    }
  });

  it("marks a meal deadline passing after the first open late", async () => {
    const { marks, setNow } = await setup({}, FIRST_OPEN);
    await marks("lunch");
    setNow("2026-11-28T16:00:00.000Z"); // Saturday 23:00.
    expect(await marks("lunch")).toEqual([...Array(5).fill("none"), "late", "none"]);
  });

  it("still marks wake, sleep and check-in facts recorded before the first open", async () => {
    const { putWake, sleepStore, post, marks, setNow } = await setup(
      { "routine.wake.level": "track" },
      "2026-11-23T05:00:00.000Z", // Monday 12:00.
    );
    await post("/routines/checkins", { routineId: "lunch" });
    putWake("2026-11-23");
    sleepStore.put({
      userId: "u1",
      nightDate: "2026-11-23",
      state: "sleeping",
      bedtimeAt: "2026-11-23T16:00:00.000Z",
      remindedAt: null,
    });
    setNow(FIRST_OPEN);
    expect((await marks("lunch")).slice(0, 2)).toEqual(["kept", "none"]);
    expect((await marks("wake"))[0]).toBe("late");
    expect((await marks("sleep"))[0]).toBe("kept");
  });

  it("leaves routines stored without a seeding instant as they were", async () => {
    const store = createMemoryRoutineDefStore();
    store.put({
      userId: "u1",
      id: "lunch",
      kind: "meal",
      name: null,
      time: "11:30",
      leadMinutes: 0,
      level: "track",
      commit: { method: "button", graceMinutes: 15, faultWeight: 1 },
      window: { from: "11:30", to: "13:30", durationMinutes: 45 },
    });
    const { marks } = await setup({}, FIRST_OPEN, store);
    expect((await marks("lunch")).slice(0, 5)).toEqual(Array(5).fill("late"));
  });

  it("fires no fault for a committed meal deadline before the first open", async () => {
    const { marks, post, faults } = await setup(
      { "routine.meals.level": "commit" },
      "2026-11-28T08:00:00.000Z", // Saturday 15:00, lunch ended 13:30.
    );
    await marks("lunch");
    await post("/routines/checkins", { routineId: "lunch" });
    expect(faults()).toEqual([]);
  });
});

/** Saturday 2026-11-28 08:00 local: before the deadlines of breakfast (08:15) and lunch (13:45). */
const EARLY = "2026-11-28T01:00:00.000Z";
/** Saturday 2026-11-28 15:00 local: lunch ended. */
const AFTERNOON = "2026-11-28T08:00:00.000Z";

describe("first sight before the routines are stored (#1394)", () => {
  const COMMITTED = { "routine.meals.level": "commit" };
  const lunchFaults = (all: EventEnvelope[]) =>
    all.filter((e) => e.id === "routine-missed-u1-lunch-2026-11-28");

  it("reads late on the routines screen for a day the job faulted", async () => {
    const { post, marks, faults, setNow } = await setup(COMMITTED, EARLY);
    await post("/weeks", { firstDay: "2026-11-23" });
    await post("/jobs/routines", {});
    setNow(AFTERNOON);
    await post("/jobs/routines", {});
    expect(lunchFaults(faults())).toHaveLength(1);
    expect((await marks("lunch"))[5]).toBe("late");
  });

  it("faults a deadline that passed between the first sight and the next job run", async () => {
    const { app, post, faults, setNow } = await setup(COMMITTED, EARLY);
    await post("/weeks", { firstDay: "2026-11-23" });
    await app.inject({ method: "GET", url: "/timetable-rows/day/2026-11-28", headers: H });
    setNow(AFTERNOON);
    await post("/jobs/routines", {});
    expect(lunchFaults(faults())).toHaveLength(1);
  });

  it("faults nothing whose deadline passed before the job first saw the user", async () => {
    const { post, marks, faults } = await setup(COMMITTED, AFTERNOON);
    await post("/weeks", { firstDay: "2026-11-23" });
    await post("/jobs/routines", {});
    expect(faults()).toEqual([]);
    expect(await marks("lunch")).toEqual(NONE);
  });

  it("faults a window the ticking service saw open, on the deployed path", async () => {
    const held = { checkinsHeldSince: new Date(0) };
    const s = await setup(COMMITTED, EARLY, undefined, held);
    await s.post("/weeks", { firstDay: "2026-11-23" });
    await s.app.inject({ method: "GET", url: "/timetable-rows/day/2026-11-28", headers: H });
    s.setNow("2026-11-28T05:00:00.000Z"); // Saturday 12:00, lunch is open.
    await s.post("/jobs/routines", {});
    expect(lunchFaults(s.faults())).toEqual([]);
    s.setNow(AFTERNOON);
    await s.post("/jobs/routines", {});
    expect(lunchFaults(s.faults())).toHaveLength(1);
    expect((await s.marks("lunch"))[5]).toBe("late");
  });

  it("records the first sight from the day range too", async () => {
    const { app, marks, setNow } = await setup({}, EARLY);
    const url = "/timetable-rows/days?from=2026-11-23&to=2026-11-29";
    expect((await app.inject({ method: "GET", url, headers: H })).statusCode).toBe(200);
    setNow(AFTERNOON);
    expect((await marks("lunch"))[5]).toBe("late");
  });

  async function dayScreen(start: string, extra: ScheduleDeps = {}) {
    const s = await setup({}, start, undefined, extra);
    const row = await s.app.inject({
      method: "POST",
      url: "/timetable-rows",
      headers: H,
      payload: {
        start: "11:30",
        end: "12:30",
        name: "Lunch",
        type: "routine_block",
        monitored: false,
        repeatDays: ["saturday"],
      },
    });
    expect(row.statusCode).toBe(201);
    const lunch = async (date: string) =>
      (await s.app.inject({ method: "GET", url: `/timetable-rows/day/${date}`, headers: H })).json()
        .data.blocks[0].occurrence as { state: string };
    return { ...s, lunch };
  }

  it("shows no meal block missed whose deadline passed before the day screen was opened", async () => {
    const { lunch } = await dayScreen(AFTERNOON);
    expect((await lunch("2026-11-28")).state).toBe("done");
  });

  it.each([
    ["the day screen", true],
    ["the routines screen", false],
  ])("keeps an already faulted day missed when %s comes first", async (_n, dayFirst) => {
    // What a user without stored routines holds from before the first sight was recorded.
    const routineStore = createMemoryRoutineStore();
    routineStore.markReminded("u1", "routine-missed-u1-lunch-2026-11-28");
    const { lunch, marks } = await dayScreen(AFTERNOON, { routineStore });
    if (dayFirst) expect((await lunch("2026-11-28")).state).toBe("missed");
    expect((await marks("lunch"))[5]).toBe("late");
    expect((await lunch("2026-11-28")).state).toBe("missed");
  });

  it("keeps the first sight of the day screen when routines are opened later", async () => {
    const { lunch, marks, setNow } = await dayScreen(EARLY);
    await lunch("2026-11-28");
    setNow(AFTERNOON);
    expect((await lunch("2026-11-28")).state).toBe("missed");
    expect((await marks("lunch"))[5]).toBe("late");
  });
});

describe("weekly review wake note", () => {
  const onTime = (date: string) => ({
    state: "graded" as const,
    grade: "pass" as const,
    receivedAt: new Date(Date.parse(`${date}T06:31:00+07:00`)).toISOString(),
  });
  const wellOf = async (app: Awaited<ReturnType<typeof setup>>["app"], weekId: string) =>
    (await app.inject({ method: "GET", url: `/weeks/${weekId}/review`, headers: H }))
      .json()
      .data.review.notes.wentWell.map((w: { messageKey: string }) => w.messageKey);
  const NOTE = "schedule.review.well.wake_on_time";

  it("keeps the note of an earlier week when wake-up is lowered and raised again", async () => {
    const { app, post, change, putWake, setNow } = await setup(
      { "routine.wake.level": "track" },
      "2026-11-23T01:00:00.000Z",
    );
    const weekId = (await post("/weeks", { firstDay: "2026-11-23" })).week.id as string;
    putWake("2026-11-24", onTime("2026-11-24"));
    setNow("2026-11-25T01:00:00.000Z");
    expect(await wellOf(app, weekId)).toContain(NOTE);
    setNow("2026-12-01T01:00:00.000Z");
    await change("wake", "track", "remind");
    setNow("2026-12-09T01:00:00.000Z");
    await change("wake", "remind", "track");
    expect(await wellOf(app, weekId)).toContain(NOTE);
  });

  it("leaves out the days of the running week before wake-up was tracked", async () => {
    const { app, post, change, putWake, setNow } = await setup(
      { "routine.wake.level": "remind" },
      "2026-11-23T01:00:00.000Z",
    );
    const weekId = (await post("/weeks", { firstDay: "2026-11-23" })).week.id as string;
    putWake("2026-11-24"); // Unanswered, at remind.
    putWake("2026-11-27", onTime("2026-11-27"));
    setNow(SATURDAY);
    expect(await wellOf(app, weekId)).not.toContain(NOTE);
    await change("wake", "remind", "track");
    // Friday was at remind too, so nothing tracked is left to praise.
    expect(await wellOf(app, weekId)).not.toContain(NOTE);
    putWake("2026-11-29", onTime("2026-11-29"));
    setNow("2026-11-29T05:00:00.000Z");
    expect(await wellOf(app, weekId)).toContain(NOTE);
  });

  it("keeps the tracked days before a spell at remind within one week", async () => {
    const { app, post, change, putWake, setNow } = await setup(
      { "routine.wake.level": "track" },
      "2026-11-23T01:00:00.000Z",
    );
    const weekId = (await post("/weeks", { firstDay: "2026-11-23" })).week.id as string;
    putWake("2026-11-23", onTime("2026-11-23"));
    setNow("2026-11-24T01:00:00.000Z");
    await change("wake", "track", "remind");
    putWake("2026-11-25");
    setNow(SATURDAY);
    await change("wake", "remind", "track");
    expect(await wellOf(app, weekId)).toContain(NOTE);
  });
});
