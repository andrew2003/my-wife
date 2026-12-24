/** User routines are reminded, checked in and, at `commit`, judged (#1723, #1747). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope, type MessageRef } from "@my-wife/contracts";
import { createPersistentFactStores, type Fact, type FactBackend } from "../src/fact-persistence";
import { createApp } from "../src/index";
import { createMemoryRoutineDefStore } from "../src/routine-defs";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Local time is UTC+7. A routine at 17:00 is 10:00Z; with grace 15 the deadline is 10:15Z and,
// as lateness counts whole minutes, a tap is late from 10:16Z.
const BEFORE = "2026-11-23T02:00:00.000Z";
const AT_TIME = "2026-11-23T10:00:30.000Z";
const AFTER_ALL = "2026-11-23T12:00:00.000Z";

const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const NO_QUIET = { "notify.quiet_hours": { from: "00:00", to: "00:00" } };

async function setup(start = BEFORE, settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const replies: MessageRef[] = [];
  let clock = start;
  const raw: Record<string, unknown> = {
    "routine.breakfast.level": "off",
    "routine.lunch.level": "off",
    "routine.dinner.level": "off",
    "routine.wake_grace_minutes": 15,
    "fault.weight.routine_missed": 3,
    ...settings,
  };
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => raw,
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    checkinsHeldSince: new Date(0),
    sendCheckinReply: async (_userId, _id, message) => void replies.push(message),
  });
  apps.push(app);
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const at = (iso: string) => {
    clock = iso;
  };
  const create = async (body: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: "POST",
      url: "/routines",
      headers: H,
      payload: { name: "Stretch", time: "17:00", level: "commit", ...body },
    });
    return res.json().data.routine.id as string;
  };
  const of = (type: string) => events.filter((e) => e.type === type);
  const tick = async (iso: string) => {
    clock = iso;
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
  };
  const asks = () =>
    of("ask.routine_checkin").map(
      (e) =>
        e.payload as {
          questionId: string;
          expiresAt: string;
          subjectRef: string;
          options: Array<{ value: string; labelKey: string }>;
          params: Record<string, unknown>;
        },
    );
  const press = async (answeredAt: string) => {
    clock = answeredAt;
    await app.onReplyReceived({
      id: `reply-${answeredAt}`,
      type: "notify.reply_received",
      occurredAt: answeredAt,
      userId: "u1",
      schemaVersion: 1,
      payload: {
        questionId: asks()[0]!.questionId,
        sourceService: "schedule",
        kind: "routine_checkin",
        value: "done",
        answeredAt,
        via: "chat",
      },
    } as EventEnvelope);
  };
  const checkIn = async (routineId: string, iso: string) => {
    clock = iso;
    return (
      await app.inject({
        method: "POST",
        url: "/routines/checkins",
        headers: H,
        payload: { routineId },
      })
    ).json().data as { recorded: boolean };
  };
  const put = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: `/routines/${id}`, headers: H, payload });
  return {
    app,
    at,
    create,
    put,
    of,
    tick,
    asks,
    press,
    checkIn,
    replies,
    events,
    raw,
    faults: () => of("routine.late_detected"),
  };
}

describe("the reminder of a committed user routine on the button method", () => {
  it("is one question with a check-in button, sent at the routine time", async () => {
    const t = await setup();
    const id = await t.create();
    await t.tick("2026-11-23T09:59:00.000Z");
    expect(t.asks()).toEqual([]);
    await t.tick(AT_TIME);
    await t.tick("2026-11-23T10:05:00.000Z");
    expect(t.asks()).toHaveLength(1);
    expect(parseEvent(t.of("ask.routine_checkin")[0]).success).toBe(true);
    expect(t.asks()[0]).toMatchObject({
      subjectRef: `routine:${id}`,
      options: [{ value: "done", labelKey: "routine.done_button" }],
      expiresAt: "2026-11-23T10:16:00.000Z",
      params: {
        messageKey: "routine.checkin.custom",
        name: "Stretch",
        time: "17:00",
        deadline: "17:15",
      },
    });
    expect(`${t.asks()[0]!.questionId}:done`.length).toBeLessThanOrEqual(64);
  });

  it("is sent the lead time early when the routine has one", async () => {
    const t = await setup();
    const id = await t.create();
    await t.put(id, { leadMinutes: 10 });
    await t.tick("2026-11-23T09:49:00.000Z");
    expect(t.asks()).toEqual([]);
    await t.tick("2026-11-23T09:50:00.000Z");
    expect(t.asks()).toHaveLength(1);
  });
});

describe.each([
  // [level, messages, questions]
  ["remind", 1, 0],
  ["track", 0, 1],
])("a user routine at %s", (level, messages, questions) => {
  it(`gets ${messages} message(s) and ${questions} question(s), once, and no fault`, async () => {
    const t = await setup();
    await t.create({ level });
    await t.tick("2026-11-23T09:59:00.000Z");
    expect(t.of("routine.reminder_due")).toEqual([]);
    expect(t.asks()).toEqual([]);
    await t.tick(AT_TIME);
    await t.tick("2026-11-23T10:05:00.000Z");
    await t.tick(AFTER_ALL);
    await t.tick("2026-11-24T02:00:00.000Z");
    expect(t.of("routine.reminder_due")).toHaveLength(messages);
    expect(t.asks()).toHaveLength(questions);
    expect(t.faults()).toEqual([]);
  });

  it("is sent nothing once the deadline passed", async () => {
    const t = await setup();
    await t.create({ level });
    await t.tick(AFTER_ALL);
    expect(t.of("routine.reminder_due")).toEqual([]);
    expect(t.asks()).toEqual([]);
  });
});

describe("the message and the question below commit", () => {
  it("names the routine and its time in the message", async () => {
    const t = await setup();
    await t.create({ level: "remind" });
    await t.tick(AT_TIME);
    const [message] = t.of("routine.reminder_due");
    expect(parseEvent(message).success).toBe(true);
    expect(message!.payload).toEqual({
      routine: "custom",
      dueAt: "2026-11-23T10:00:00.000Z",
      messageKey: "routine.reminder.custom",
      params: { name: "Stretch", time: "17:00" },
    });
  });

  it("records a tap at track and answers it", async () => {
    const t = await setup();
    await t.create({ level: "track" });
    await t.tick(AT_TIME);
    await t.press("2026-11-23T10:05:00.000Z");
    expect(t.replies.map((r) => r.key)).toEqual(["routine.checkin_recorded"]);
    expect(t.of("routine.checkin_recorded")).toHaveLength(1);
  });

  it.each([
    ["before", "2026-11-23T09:55:00.000Z", 1],
    ["after", "2026-11-23T10:05:00.000Z", 0],
  ])("raised to commit %s the routine time: %s", async (_name, raisedAt, commitFaults) => {
    const t = await setup();
    const id = await t.create({ level: "track" });
    await t.put(id, { leadMinutes: 10 });
    await t.tick("2026-11-23T09:50:00.000Z");
    expect(t.asks()).toHaveLength(1);
    t.at(raisedAt as string);
    const raised = await t.app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: id, from: "track", to: "commit" },
    });
    expect(raised.statusCode).toBe(200);
    await t.tick("2026-11-23T10:06:00.000Z");
    await t.tick(AFTER_ALL);
    // A question asked at `track` promised nothing; a committed one has to follow it.
    expect(t.asks()).toHaveLength(1 + (commitFaults as number));
    expect(t.faults()).toHaveLength(commitFaults as number);
    const ids = t.asks().map((a) => a.questionId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("the check-in event of a user routine", () => {
  it.each([
    ["before the time", "2026-11-23T09:59:00.000Z", 0],
    ["at the time", "2026-11-23T10:00:00.000Z", 0],
    ["after it", "2026-11-23T10:05:30.000Z", 5],
  ])("carries the minutes late for a check-in %s", async (_name, iso, minutesLate) => {
    const t = await setup();
    const id = await t.create();
    await t.put(id, { leadMinutes: 10 });
    await t.tick("2026-11-23T09:50:00.000Z");
    await t.checkIn(id, iso as string);
    await t.checkIn(id, iso as string);
    expect(t.of("routine.checkin_recorded").map((e) => e.payload)).toEqual([
      { kind: "custom", at: iso, minutesLate },
    ]);
    expect(parseEvent(t.of("routine.checkin_recorded")[0]).success).toBe(true);
  });
});

describe("judging a committed user routine", () => {
  it("raises routine_missed with the routine's weight when nobody checks in", async () => {
    const t = await setup();
    const id = await t.create();
    await t.put(id, { commit: { faultWeight: 5 } });
    await t.tick(AT_TIME);
    await t.tick("2026-11-23T10:15:59.000Z");
    expect(t.faults()).toEqual([]);
    await t.tick(AFTER_ALL);
    await t.tick("2026-11-24T02:00:00.000Z");
    expect(t.faults()).toHaveLength(1);
    expect(parseEvent(t.faults()[0]).success).toBe(true);
    expect(t.faults()[0]!.payload).toMatchObject({
      routine: "custom",
      faultType: "routine_missed",
      occurredAt: "2026-11-23T10:15:00.000Z",
      minutesLate: 16,
      weight: 5,
      checkinWindow: { from: "2026-11-23T10:00:00.000Z", to: "2026-11-23T10:15:00.000Z" },
    });
  });

  it.each([
    ["at the time", AT_TIME, 0],
    ["in the last minute of grace", "2026-11-23T10:15:59.999Z", 0],
    ["just after the grace", "2026-11-23T10:16:00.000Z", 1],
  ])("a tap %s raises %s fault(s)", async (_name, pressedAt, faults) => {
    const t = await setup();
    await t.create();
    await t.tick(AT_TIME);
    await t.press(pressedAt as string);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(faults as number);
    expect(t.replies.map((r) => r.key)).toEqual([
      faults ? "routine.checkin_late" : "routine.checkin_recorded",
    ]);
    expect(t.of("routine.checkin_recorded")).toMatchObject([{ payload: { kind: "custom" } }]);
  });

  it("accepts the check-in route", async () => {
    const t = await setup();
    const id = await t.create();
    await t.tick(AT_TIME);
    expect(await t.checkIn(id, "2026-11-23T10:05:00.000Z")).toEqual({ recorded: true });
    expect(await t.checkIn(id, "2026-11-23T10:06:00.000Z")).toEqual({ recorded: false });
    await t.tick(AFTER_ALL);
    expect(t.faults()).toEqual([]);
  });

  it("counts a check-in after midnight for the still open routine of the day before", async () => {
    const t = await setup(BEFORE, NO_QUIET);
    const id = await t.create({ time: "23:50" });
    await t.tick("2026-11-23T16:50:30.000Z");
    await t.checkIn(id, "2026-11-23T17:02:00.000Z");
    await t.tick("2026-11-23T17:30:00.000Z");
    expect(t.faults()).toEqual([]);
  });

  it("judges a routine at midnight when it has no quiet hours", async () => {
    const t = await setup(BEFORE, NO_QUIET);
    await t.create({ time: "00:00" });
    await t.tick("2026-11-23T17:00:30.000Z");
    expect(t.asks()).toHaveLength(1);
    await t.tick("2026-11-23T18:00:00.000Z");
    expect(t.faults()).toHaveLength(1);
  });

  it("asks nothing of a day committed after the routine time", async () => {
    const t = await setup("2026-11-23T10:05:00.000Z");
    await t.create();
    await t.tick("2026-11-23T10:06:00.000Z");
    await t.tick(AFTER_ALL);
    expect(t.asks()).toEqual([]);
    expect(t.faults()).toEqual([]);
  });

  it("raises no fault for occurrences it never asked about", async () => {
    const t = await setup();
    await t.create();
    // Nothing ran at the time of day one or two.
    await t.tick("2026-11-24T12:00:00.000Z");
    await t.tick("2026-11-25T02:00:00.000Z");
    expect(t.asks()).toEqual([]);
    expect(t.faults()).toEqual([]);
  });

  it("raises no fault for a stored method that cannot be judged", async () => {
    const events: EventEnvelope[] = [];
    let clock = BEFORE;
    const app = await createApp(config, {
      publish: (e: EventEnvelope) => void events.push(e),
      readSettings: async () => ({
        "routine.meals.level": "off",
        "routine.commit.custom": { method: "web_activity" },
      }),
      now: () => new Date(clock),
      routineStore: createMemoryRoutineStore(),
      checkinsHeldSince: new Date(0),
    });
    apps.push(app);
    await app.inject({
      method: "POST",
      url: "/weeks",
      headers: H,
      payload: { firstDay: "2026-11-23" },
    });
    await app.inject({
      method: "POST",
      url: "/routines",
      headers: H,
      payload: { name: "Read", time: "17:00", level: "commit" },
    });
    for (const iso of [AT_TIME, AFTER_ALL]) {
      clock = iso;
      await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    }
    const types = events.map((e) => e.type);
    expect(types).not.toContain("ask.routine_checkin");
    expect(types).not.toContain("routine.late_detected");
  });

  it("keeps judging until a deletion takes effect", async () => {
    const t = await setup();
    const id = await t.create();
    await t.app.inject({ method: "DELETE", url: `/routines/${id}`, headers: H });
    await t.tick(AT_TIME);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
    await t.tick("2026-11-30T10:00:30.000Z");
    await t.tick("2026-11-30T12:00:00.000Z");
    expect(t.faults()).toHaveLength(1);
    expect(t.asks()).toHaveLength(1);
  });
});

describe("quiet hours", () => {
  // notify holds a question until quiet hours end and drops it once expired. The default quiet
  // hours are 23:00 to 06:30; local time is UTC+7.
  it.each([
    ["ends after the deadline", "06:00", "2026-11-23T23:00:30.000Z", undefined, 0],
    ["ends at the deadline", "06:15", "2026-11-23T23:15:30.000Z", undefined, 0],
    ["ends before the deadline", "06:20", "2026-11-23T23:20:30.000Z", undefined, 1],
    ["starts after the question was sent", "22:59", "2026-11-23T15:59:30.000Z", undefined, 1],
    ["has started", "23:00", "2026-11-23T16:00:30.000Z", undefined, 0],
    ["is the user's own", "17:00", AT_TIME, { from: "16:00", to: "18:00" }, 0],
    ["is empty", "06:00", "2026-11-23T23:00:30.000Z", { from: "00:00", to: "00:00" }, 1],
  ])("that %s: a routine at %s", async (_name, time, askedAt, quiet, faults) => {
    const t = await setup(BEFORE, quiet ? { "notify.quiet_hours": quiet } : {});
    await t.create({ time });
    // Created the day before the morning cases, so their first occurrence is the next one.
    await t.tick(askedAt as string);
    expect(t.asks()).toHaveLength(1);
    await t.tick(new Date(Date.parse(askedAt as string) + 3_600_000).toISOString());
    expect(t.faults()).toHaveLength(faults as number);
  });

  it("does not show the unreachable day as late", async () => {
    const t = await setup(BEFORE, { "notify.quiet_hours": { from: "16:00", to: "18:00" } });
    await t.create();
    await t.tick(AT_TIME);
    await t.tick(AFTER_ALL);
    const res = await t.app.inject({ method: "GET", url: "/routines", headers: H });
    const card = res.json().data.routines.find((r: { kind: string }) => r.kind === "custom") as {
      week: Array<{ date: string; mark: string }>;
    };
    expect(card.week.find((d) => d.date === "2026-11-23")?.mark).toBe("none");
  });
});

describe("an edit after the question was sent", () => {
  it.each([
    ["a shorter grace", { commit: { graceMinutes: 0 } }],
    ["an earlier time", { time: "16:00" }],
    ["a later time", { time: "19:00" }],
  ])("to %s keeps the deadline that was asked", async (_name, edit) => {
    const t = await setup();
    const id = await t.create();
    await t.tick(AT_TIME);
    t.at("2026-11-23T10:01:00.000Z");
    await t.put(id, edit);
    await t.tick("2026-11-23T10:05:00.000Z");
    await t.tick("2026-11-23T10:15:59.000Z");
    expect(t.asks()).toHaveLength(1);
    expect(t.faults()).toEqual([]);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
    expect(t.faults()[0]!.payload).toMatchObject({
      occurredAt: "2026-11-23T10:15:00.000Z",
      minutesLate: 16,
    });
  });

  it("answers a tap by the grace that was asked", async () => {
    const t = await setup();
    const id = await t.create();
    await t.tick(AT_TIME);
    await t.put(id, { commit: { graceMinutes: 0 } });
    await t.press("2026-11-23T10:10:00.000Z");
    await t.tick(AFTER_ALL);
    expect(t.faults()).toEqual([]);
    expect(t.replies.map((r) => r.key)).toEqual(["routine.checkin_recorded"]);
  });

  it("to the time zone keeps the instant that was asked", async () => {
    const t = await setup();
    await t.create();
    await t.tick(AT_TIME);
    t.raw["calendar.time_zone"] = "Asia/Tokyo";
    await t.tick("2026-11-23T10:15:59.000Z");
    expect(t.faults()).toEqual([]);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
    expect(t.faults()[0]!.payload).toMatchObject({ occurredAt: "2026-11-23T10:15:00.000Z" });
  });
});

describe("lowering from commit", () => {
  it("keeps asking and judging until it takes effect next week", async () => {
    const t = await setup();
    const id = await t.create();
    await t.app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: id, from: "commit", to: "track" },
    });
    await t.tick(AT_TIME);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
    await t.tick("2026-11-30T10:00:30.000Z");
    await t.tick("2026-11-30T12:00:00.000Z");
    // From then on it is at `track`: still asked, never judged.
    expect(t.asks()).toHaveLength(2);
    expect(t.faults()).toHaveLength(1);
  });
});

describe("the last occurrence of a deleted routine", () => {
  // The deletion takes effect at 00:00 local on Monday the 30th (17:00Z on the 29th); the
  // Sunday occurrence at 23:50 has its deadline at 00:05.
  async function deleted() {
    const t = await setup(BEFORE, NO_QUIET);
    const id = await t.create({ time: "23:50" });
    await t.app.inject({ method: "DELETE", url: `/routines/${id}`, headers: H });
    await t.tick("2026-11-29T16:50:30.000Z");
    const list = async () => {
      const res = await t.app.inject({ method: "GET", url: "/routines", headers: H });
      return (res.json().data.routines as Array<{ id: string }>).map((r) => r.id);
    };
    return { t, id, list };
  }

  it("is judged although the routine was listed after the deletion took effect", async () => {
    const { t, id, list } = await deleted();
    expect(t.asks()).toHaveLength(1);
    t.at("2026-11-29T17:01:00.000Z");
    expect(await list()).not.toContain(id);
    await t.tick("2026-11-29T18:00:00.000Z");
    expect(t.faults()).toHaveLength(1);
  });

  it("can still be checked in", async () => {
    const { t, list } = await deleted();
    t.at("2026-11-29T17:01:00.000Z");
    await list();
    await t.press("2026-11-29T17:02:00.000Z");
    await t.tick("2026-11-29T18:00:00.000Z");
    expect(t.faults()).toEqual([]);
    expect(t.replies.map((r) => r.key)).toEqual(["routine.checkin_recorded"]);
  });

  it("cannot be edited, and is gone once nothing of it can be judged", async () => {
    const { t, id, list } = await deleted();
    t.at("2026-11-29T17:01:00.000Z");
    expect((await t.put(id, { time: "10:00" })).statusCode).toBe(404);
    t.at("2026-12-04T00:00:00.000Z");
    expect(await list()).not.toContain(id);
    expect((await t.put(id, { time: "10:00" })).statusCode).toBe(404);
  });
});

describe("a check-in before midnight for a routine just after it", () => {
  it.each([
    ["before the question", false],
    ["after the question", true],
  ])("counts for the next day, %s", async (_name, asked) => {
    const t = await setup(BEFORE, NO_QUIET);
    const id = await t.create({ time: "00:05" });
    await t.put(id, { leadMinutes: 30 });
    // 23:40 local on the 23rd; the routine of the 24th is due at 17:05Z.
    if (asked) await t.tick("2026-11-23T16:36:00.000Z");
    expect(await t.checkIn(id, "2026-11-23T16:40:00.000Z")).toEqual({ recorded: true });
    await t.tick("2026-11-23T16:41:00.000Z");
    await t.tick("2026-11-23T18:00:00.000Z");
    expect(t.faults()).toEqual([]);
  });
});

describe("a restart over persisted facts", () => {
  it("still judges the question that was asked, once", async () => {
    const rows = new Map<string, Fact>();
    const backend: FactBackend = {
      load: async () => [...rows.values()],
      save: async (_userId, facts) => {
        for (const f of facts) rows.set(`${f.kind}/${f.key}`, structuredClone(f));
      },
    };
    const defs = createMemoryRoutineDefStore();
    const events: EventEnvelope[] = [];
    let clock = BEFORE;
    const start = async () => {
      const stores = createPersistentFactStores(backend);
      const app = await createApp(config, {
        ...stores,
        routineStore: { ...createMemoryRoutineStore(), ...stores.routineFacts },
        routineDefStore: defs,
        publish: (e: EventEnvelope) => void events.push(e),
        readSettings: async () => ({
          "routine.meals.level": "off",
          "routine.wake_grace_minutes": 15,
        }),
        now: () => new Date(clock),
        checkinsHeldSince: new Date(0),
      });
      apps.push(app);
      await app.inject({
        method: "POST",
        url: "/weeks",
        headers: H,
        payload: { firstDay: "2026-11-23" },
      });
      const tick = async (iso: string) => {
        clock = iso;
        await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
      };
      return { app, tick };
    };
    const before = await start();
    const created = await before.app.inject({
      method: "POST",
      url: "/routines",
      headers: H,
      payload: { name: "Stretch", time: "17:00", level: "commit" },
    });
    expect(created.statusCode).toBe(200);
    await before.tick(AT_TIME);
    const restarted = await start();
    await restarted.tick("2026-11-23T10:05:00.000Z");
    await restarted.tick(AFTER_ALL);
    const count = (type: string) => events.filter((e) => e.type === type).length;
    expect(count("ask.routine_checkin")).toBe(1);
    expect(count("routine.late_detected")).toBe(1);
  });
});
