/** A committed meal on the button method offers a check-in button (#1720). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope, type MessageRef } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Local time is UTC+7: the lunch window is 04:30Z to 06:30Z and the deadline, with grace 15, is
// 06:45Z. Lateness counts whole minutes, so a press is late from 06:46Z.
const IN_WINDOW = "2026-11-23T04:31:00.000Z";
const AFTER_ALL = "2026-11-23T08:00:00.000Z";

const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup(settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const replies: Array<{ id: string; message: MessageRef }> = [];
  let clock = "2026-11-23T02:00:00.000Z";
  const raw: Record<string, unknown> = {
    "routine.breakfast.level": "off",
    "routine.lunch.level": "commit",
    "routine.dinner.level": "off",
    "routine.commit.lunch": { method: "button", grace_minutes: 15, fault_weight: 2 },
    ...settings,
  };
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => raw,
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    checkinsHeldSince: new Date(0),
    sendCheckinReply: async (_userId, id, message) => void replies.push({ id, message }),
  });
  apps.push(app);
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  await app.inject({ method: "GET", url: "/routines", headers: H });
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
  const press = async (answeredAt: string, over: Record<string, string> = {}, at = answeredAt) => {
    clock = at;
    await app.onReplyReceived({
      id: `reply-${answeredAt}`,
      type: "notify.reply_received",
      occurredAt: at,
      userId: "u1",
      schemaVersion: 1,
      payload: {
        questionId: asks()[0]?.questionId ?? "checkin.none",
        sourceService: "schedule",
        kind: "routine_checkin",
        value: "done",
        answeredAt,
        via: "chat",
        ...over,
      },
    } as EventEnvelope);
  };
  const raise = (routineId: string, from: string, to: string) =>
    app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId, from, to },
    });
  return {
    raise,
    at: (iso: string) => void (clock = iso),
    events,
    of,
    tick,
    asks,
    press,
    replies,
    raw,
    faults: () => of("routine.late_detected"),
    reminders: () => of("routine.reminder_due"),
  };
}

describe("the reminder of a committed meal on the button method", () => {
  it("is one question with a check-in button, not a plain reminder", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.tick("2026-11-23T05:00:00.000Z");
    expect(t.reminders()).toEqual([]);
    expect(t.asks()).toHaveLength(1);
    expect(parseEvent(t.of("ask.routine_checkin")[0]).success).toBe(true);
    const [ask] = t.asks();
    expect(ask).toMatchObject({
      subjectRef: "routine:lunch",
      options: [{ value: "done", labelKey: "routine.checkin_button" }],
      // The button stays usable through the deadline itself.
      expiresAt: "2026-11-23T06:46:00.000Z",
      params: {
        messageKey: "routine.meal_checkin.lunch",
        from: "11:30",
        to: "13:30",
        minutes: 30,
        deadline: "13:45",
      },
    });
    // Telegram takes at most 64 bytes of `<questionId>:<value>`; ids use no colon.
    expect(ask!.questionId).not.toContain(":");
    expect(`${ask!.questionId}:done`.length).toBeLessThanOrEqual(64);
  });

  it.each([
    ["remind", { "routine.lunch.level": "remind" }],
    ["commit with another method", { "routine.commit.lunch": { method: "photo_challenge" } }],
  ])("stays a plain reminder at %s", async (_name, settings) => {
    const t = await setup(settings);
    await t.tick(IN_WINDOW);
    expect(t.asks()).toEqual([]);
    expect(t.reminders()).toHaveLength(1);
  });

  it("is asked too when the meal is committed after the plain reminder", async () => {
    const t = await setup({ "routine.lunch.level": "remind" });
    await t.tick(IN_WINDOW);
    expect(t.asks()).toEqual([]);
    await t.raise("lunch", "remind", "commit");
    await t.tick("2026-11-23T05:00:00.000Z");
    expect(t.asks()).toHaveLength(1);
  });
});

describe("a starter meal at track", () => {
  const TRACK = { "routine.lunch.level": "track" };

  it("is asked for a check-in once, not sent a plain reminder", async () => {
    const t = await setup(TRACK);
    await t.tick(IN_WINDOW);
    await t.tick("2026-11-23T05:00:00.000Z");
    expect(t.reminders()).toEqual([]);
    expect(t.asks()).toHaveLength(1);
    expect(parseEvent(t.of("ask.routine_checkin")[0]).success).toBe(true);
    expect(t.asks()[0]).toMatchObject({
      subjectRef: "routine:lunch",
      options: [{ value: "done", labelKey: "routine.checkin_button" }],
      expiresAt: "2026-11-23T06:46:00.000Z",
      params: { messageKey: "routine.meal_checkin.lunch", deadline: "13:45" },
    });
  });

  it("is asked when raised from remind inside its window, after the plain reminder", async () => {
    const t = await setup({ "routine.lunch.level": "remind" });
    await t.tick(IN_WINDOW);
    await t.raise("lunch", "remind", "track");
    t.raw["routine.lunch.level"] = "track";
    await t.tick("2026-11-23T05:00:00.000Z");
    await t.tick(AFTER_ALL);
    expect(t.reminders()).toHaveLength(1);
    expect(t.asks()).toHaveLength(1);
    expect(t.faults()).toEqual([]);
  });

  it("raises no fault when nobody presses the button", async () => {
    const t = await setup(TRACK);
    await t.tick(IN_WINDOW);
    await t.tick(AFTER_ALL);
    await t.tick("2026-11-24T02:00:00.000Z");
    expect(t.asks()).toHaveLength(1);
    expect(t.faults()).toEqual([]);
  });

  it.each([
    ["in time", IN_WINDOW, "routine.checkin_recorded"],
    ["late", "2026-11-23T07:30:00.000Z", "routine.checkin_late"],
  ])("records a press %s without a fault", async (_name, pressedAt, reply) => {
    const t = await setup(TRACK);
    await t.tick(IN_WINDOW);
    await t.press(pressedAt);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toEqual([]);
    expect(t.of("routine.checkin_recorded")).toHaveLength(1);
    expect(t.replies.map((r) => r.message.key)).toEqual([reply]);
  });

  it.each([
    ["inside the window", "2026-11-23T05:00:00.000Z"],
    ["during the grace", "2026-11-23T06:40:00.000Z"],
  ])("raises no fault when committed %s and the job runs only later", async (_name, at) => {
    const t = await setup(TRACK);
    await t.tick(IN_WINDOW);
    t.at(at);
    await t.raise("lunch", "track", "commit");
    await t.tick(AFTER_ALL);
    await t.tick("2026-11-24T02:00:00.000Z");
    expect(t.faults()).toEqual([]);
  });

  it("is asked again, and then judged, when committed inside the window", async () => {
    const t = await setup(TRACK);
    await t.tick(IN_WINDOW);
    await t.raise("lunch", "track", "commit");
    await t.tick("2026-11-23T05:00:00.000Z");
    expect(t.asks()).toHaveLength(2);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
  });
});

describe("pressing the check-in button", () => {
  it.each([
    ["inside the window", IN_WINDOW, 0],
    ["at the end of the window", "2026-11-23T06:30:00.000Z", 0],
    ["at the deadline", "2026-11-23T06:45:00.000Z", 0],
    ["in the last minute of grace", "2026-11-23T06:45:59.999Z", 0],
    ["just after the grace", "2026-11-23T06:46:00.000Z", 1],
    ["long after the deadline", "2026-11-23T07:30:00.000Z", 1],
  ])("%s raises %s fault(s)", async (_name, pressedAt, faults) => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.press(pressedAt as string);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(faults as number);
    expect(t.of("routine.checkin_recorded").map((e) => e.payload)).toMatchObject([
      { kind: "meal", at: pressedAt },
    ]);
    expect(t.replies.map((r) => r.message.key)).toEqual([
      faults ? "routine.checkin_late" : "routine.checkin_recorded",
    ]);
  });

  it("raises the fault when nobody presses it", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
  });

  it("is judged by the time of the press, not of its arrival", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.press("2026-11-23T06:45:00.000Z", {}, "2026-11-23T06:46:30.000Z");
    await t.tick(AFTER_ALL);
    expect(t.faults()).toEqual([]);
  });

  it("counts for the day of the button when it arrives the next day", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.press("2026-11-24T02:00:00.000Z");
    await t.tick("2026-11-24T02:01:00.000Z");
    expect(t.faults()).toHaveLength(1);
    // The next day still asks its own question and has no check-in yet.
    await t.tick("2026-11-24T04:31:00.000Z");
    expect(t.asks()).toHaveLength(2);
  });

  it("records once and answers once when delivered twice", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.press(IN_WINDOW);
    await t.press(IN_WINDOW);
    expect(t.of("routine.checkin_recorded")).toHaveLength(1);
    expect(t.replies).toHaveLength(1);
    expect(t.replies[0]!.message.params).toEqual({ time: "11:31" });
  });

  it.each([
    ["another sender", { sourceService: "monitor" }],
    ["another kind", { kind: "other" }],
    ["an unknown question", { questionId: "checkin.lunch" }],
  ])("ignores a reply of %s", async (_name, over) => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.press(IN_WINDOW, over);
    expect(t.of("routine.checkin_recorded")).toEqual([]);
    expect(t.replies).toEqual([]);
  });
});
