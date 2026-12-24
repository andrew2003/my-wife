/** A committed user routine on the button method is reminded, checked in and judged (#1723). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope, type MessageRef } from "@my-wife/contracts";
import { createApp } from "../src/index";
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

async function setup(start = BEFORE) {
  const events: EventEnvelope[] = [];
  const replies: MessageRef[] = [];
  let clock = start;
  const raw: Record<string, unknown> = {
    "routine.breakfast.level": "off",
    "routine.lunch.level": "off",
    "routine.dinner.level": "off",
    "routine.wake_grace_minutes": 15,
    "fault.weight.routine_missed": 3,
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

  it.each(["remind", "track"])("is not asked at %s, and nothing is judged", async (level) => {
    const t = await setup();
    await t.create({ level });
    await t.tick(AT_TIME);
    await t.tick(AFTER_ALL);
    expect(t.asks()).toEqual([]);
    expect(t.faults()).toEqual([]);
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
    // The contract has no check-in kind for a user routine.
    expect(t.of("routine.checkin_recorded")).toEqual([]);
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
    const t = await setup();
    const id = await t.create({ time: "23:50" });
    await t.tick("2026-11-23T16:50:30.000Z");
    await t.checkIn(id, "2026-11-23T17:02:00.000Z");
    await t.tick("2026-11-23T17:30:00.000Z");
    expect(t.faults()).toEqual([]);
  });

  it("judges a routine at midnight", async () => {
    const t = await setup();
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

  it("keeps judging until a lowering or deletion takes effect", async () => {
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
