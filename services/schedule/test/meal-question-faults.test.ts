/** A meal fault rests on a question that could reach the chat, and on the deadline it named (#1747). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, MessageRef } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// Local time is UTC+7: the lunch window is 04:30Z to 06:30Z and the deadline, with grace 15, is
// 06:45Z. Lateness counts whole minutes, so a tap is late from 06:46Z.
const IN_WINDOW = "2026-11-23T04:31:00.000Z";
const AFTER_ALL = "2026-11-23T08:00:00.000Z";

const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup(settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const replies: MessageRef[] = [];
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
    sendCheckinReply: async (_userId, _id, message) => void replies.push(message),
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
  const asks = () => of("ask.routine_checkin").map((e) => e.payload as { questionId: string });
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
        via: "messages",
      },
    } as EventEnvelope);
  };
  const edit = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: "PUT", url: "/routines/lunch", headers: H, payload });
    expect(res.statusCode).toBe(200);
  };
  const lunchCard = async () => {
    const res = await app.inject({ method: "GET", url: "/routines", headers: H });
    return (
      res.json().data.routines as Array<{
        id: string;
        week: Array<{ date: string; mark: string }>;
      }>
    ).find((r) => r.id === "lunch")!;
  };
  const row = async () => {
    const res = await app.inject({
      method: "POST",
      url: "/timetable-rows",
      headers: H,
      payload: {
        start: "11:30",
        end: "12:00",
        name: "Lunch",
        type: "routine_block",
        monitored: false,
        repeatDays: ["monday"],
      },
    });
    expect(res.statusCode).toBe(201);
  };
  const day = async (iso: string) => {
    clock = iso;
    const res = await app.inject({
      method: "GET",
      url: "/timetable-rows/days?from=2026-11-23&to=2026-11-23",
      headers: H,
    });
    expect(res.statusCode).toBe(200);
    return res.json().data.days[0].outcome as string;
  };
  return {
    row,
    day,
    at: (iso: string) => void (clock = iso),
    raw,
    tick,
    asks,
    press,
    edit,
    lunchCard,
    replies,
    faults: () => of("routine.late_detected"),
  };
}

describe("a meal question held by quiet hours", () => {
  it.each([
    ["end after the deadline", { from: "11:00", to: "14:00" }, 0],
    ["end at the deadline", { from: "11:00", to: "13:45" }, 0],
    ["end before the deadline", { from: "11:00", to: "13:40" }, 1],
    ["start after the question was sent", { from: "11:32", to: "14:00" }, 1],
    ["are empty", { from: "00:00", to: "00:00" }, 1],
  ])("that %s", async (_name, quiet, faults) => {
    const t = await setup({ "notify.quiet_hours": quiet });
    await t.tick(IN_WINDOW);
    expect(t.asks()).toHaveLength(1);
    await t.tick(AFTER_ALL);
    await t.tick("2026-11-24T02:00:00.000Z");
    expect(t.faults()).toHaveLength(faults as number);
  });

  it("raises no fault for a late tap on it from Messages, and no late mark without one", async () => {
    const quiet = { "notify.quiet_hours": { from: "11:00", to: "14:00" } };
    const late = await setup(quiet);
    await late.tick(IN_WINDOW);
    await late.press("2026-11-23T07:30:00.000Z");
    await late.tick(AFTER_ALL);
    expect(late.faults()).toEqual([]);

    const silent = await setup(quiet);
    await silent.tick(IN_WINDOW);
    await silent.tick(AFTER_ALL);
    const card = await silent.lunchCard();
    expect(card.week.find((d) => d.date === "2026-11-23")?.mark).toBe("none");
  });
});

describe("an edit after a meal was asked", () => {
  it.each([["a shorter grace", { commit: { graceMinutes: 0 } }]])(
    "to %s keeps the deadline that was asked",
    async (_name, edit) => {
      const t = await setup();
      await t.tick(IN_WINDOW);
      await t.edit(edit);
      await t.tick("2026-11-23T05:00:00.000Z");
      await t.tick("2026-11-23T06:45:59.000Z");
      expect(t.asks()).toHaveLength(1);
      expect(t.faults()).toEqual([]);
      await t.tick(AFTER_ALL);
      expect(t.faults()).toHaveLength(1);
      expect(t.faults()[0]!.payload).toMatchObject({
        occurredAt: "2026-11-23T06:45:00.000Z",
        minutesLate: 16,
        checkinWindow: { from: "2026-11-23T04:30:00.000Z", to: "2026-11-23T06:45:00.000Z" },
      });
    },
  );

  it("to the time zone keeps the instant that was asked", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    t.raw["calendar.time_zone"] = "Asia/Tokyo";
    await t.tick("2026-11-23T06:45:59.000Z");
    expect(t.faults()).toEqual([]);
    await t.tick(AFTER_ALL);
    expect(t.faults()).toHaveLength(1);
    expect(t.faults()[0]!.payload).toMatchObject({ occurredAt: "2026-11-23T06:45:00.000Z" });
  });

  it("answers a tap and marks the day by the grace that was asked", async () => {
    const t = await setup();
    await t.tick(IN_WINDOW);
    await t.edit({ commit: { graceMinutes: 0 } });
    await t.press("2026-11-23T06:40:00.000Z");
    await t.tick(AFTER_ALL);
    expect(t.faults()).toEqual([]);
    expect(t.replies.map((r) => r.key)).toEqual(["routine.checkin_recorded"]);
    const card = await t.lunchCard();
    expect(card.week.find((d) => d.date === "2026-11-23")?.mark).toBe("kept");
  });
});

describe("the day strip of an asked meal", () => {
  it("is not late for a question that could not reach the chat", async () => {
    const t = await setup({ "notify.quiet_hours": { from: "11:00", to: "14:00" } });
    await t.row();
    await t.tick(IN_WINDOW);
    expect(await t.day(AFTER_ALL)).not.toBe("something_late");
  });

  it("is not late for a tap within the grace that was asked", async () => {
    const t = await setup();
    await t.row();
    await t.tick(IN_WINDOW);
    await t.edit({ commit: { graceMinutes: 0 } });
    await t.press("2026-11-23T06:40:00.000Z");
    expect(await t.day(AFTER_ALL)).not.toBe("something_late");
  });
});
