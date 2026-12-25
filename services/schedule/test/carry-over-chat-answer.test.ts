/** A carry-over question answered in chat, also while its expiry is deferred (#1818). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope, type MessageRef } from "@my-wife/contracts";
import { createApp, createMemorySessionStore } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const HOUR_MS = 3_600_000;
/** The local midnight that ends 2026-11-23 in Asia/Ho_Chi_Minh. */
const END = Date.parse("2026-11-23T17:00:00.000Z");

async function setup() {
  const events: EventEnvelope[] = [];
  const replies: { userId: string; id: string; message: MessageRef }[] = [];
  let current = new Date(END - 2 * HOUR_MS);
  const app = await createApp(config, {
    sessionStore: createMemorySessionStore(),
    now: () => current,
    publish: (e) => void events.push(e),
    readSettings: async () => ({
      "calendar.time_zone": "Asia/Ho_Chi_Minh",
      "schedule.carry_over_rule": "ask",
      "notify.quiet_hours": { start: "03:00", end: "03:00" },
    }),
    carryOverAskExpiryMs: HOUR_MS,
    sendCheckinReply: async (userId, id, message) => void replies.push({ userId, id, message }),
  });
  const post = (url: string, payload?: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers: H, ...(payload ? { payload } : {}) });
  const get = async (url: string) =>
    (await app.inject({ method: "GET", url, headers: H })).json().data;
  const setNow = (ms: number) => void (current = new Date(ms));
  const created = await post("/tasks", {
    title: "Write report",
    day: "2026-11-23",
    kind: "desk",
    estimatedMinutes: 30,
    monitoringProfile: "none",
  });
  const taskId = created.json().data.task.id as string;
  setNow(END);
  await app.runDayEndJob(current);
  const ask = events.find((e) => e.type === "ask.carry_over")!.payload as {
    questionId: string;
    expiresAt: string;
  };
  const expiry = Date.parse(ask.expiresAt);
  const start = () => post("/sessions/start", { taskId });
  const answer = async (value: string, userId = "u1") => {
    await app.onReplyReceived({
      id: `reply-${value}`,
      type: "notify.reply_received",
      occurredAt: current.toISOString(),
      userId,
      schemaVersion: EVENT_SCHEMA_VERSION,
      payload: {
        questionId: ask.questionId,
        sourceService: "schedule",
        kind: "carry_over",
        value,
        answeredAt: current.toISOString(),
        via: "chat",
      },
    });
  };
  const task = async () => (await get(`/tasks/${taskId}`)).task;
  const active = async () => (await get(`/sessions/active?taskId=${taskId}`)).session;
  const carried = () => events.filter((e) => e.type === "task.carried").length;
  const dayEnd = () => app.runDayEndJob(current);
  return { app, post, replies, expiry, start, answer, task, active, carried, setNow, dayEnd };
}

const APPLIED = "schedule.carry_over.answer.applied";
const NOT_APPLIED = "schedule.carry_over.answer.not_applied";

describe("a carry-over question answered in chat", () => {
  it.each([
    ["roll_forward", { state: "planned", day: "2026-11-24" }, 1],
    ["lower_priority", { state: "planned", day: "2026-11-24", priority: "low" }, 1],
    ["skip", { state: "skipped", day: "2026-11-23" }, 0],
  ])("applies %s while the expiry is deferred", async (value, expected, carries) => {
    const s = await setup();
    await s.start();
    s.setNow(s.expiry + HOUR_MS);
    await s.dayEnd();

    await s.answer(value);

    expect(await s.task()).toMatchObject(expected);
    expect(await s.active()).toBeNull();
    expect(s.carried()).toBe(carries);
    expect(s.replies).toEqual([
      expect.objectContaining({
        userId: "u1",
        message: { key: APPLIED, params: { title: "Write report" } },
      }),
    ]);
  });

  it("applies an answer given before the expiry", async () => {
    const s = await setup();
    s.setNow(s.expiry - 1);
    await s.answer("roll_forward");
    expect(await s.task()).toMatchObject({ day: "2026-11-24" });
    expect(s.replies.map((r) => r.message.key)).toEqual([APPLIED]);
  });

  it("changes nothing once the day-end job has applied the question", async () => {
    const s = await setup();
    s.setNow(s.expiry);
    await s.dayEnd();
    const before = await s.task();
    await s.start();

    await s.answer("skip");

    expect(await s.task()).toMatchObject({ day: before.day, state: "in_progress" });
    expect(await s.active()).not.toBeNull();
    expect(s.carried()).toBe(1);
    expect(s.replies.map((r) => r.message)).toEqual([{ key: NOT_APPLIED, params: {} }]);
  });

  it.each([
    ["without an open session", false, 1],
    ["after the deferral limit", true, 6 * HOUR_MS],
  ])("refuses a late answer %s", async (_name, open, late) => {
    const s = await setup();
    if (open) await s.start();
    s.setNow(s.expiry + late);

    await s.answer("skip");

    expect(await s.task()).toMatchObject({ day: "2026-11-23" });
    expect((await s.task()).state).not.toBe("skipped");
    expect(s.replies.map((r) => r.message.key)).toEqual([NOT_APPLIED]);
  });

  it("does not reopen a task finished in the meantime", async () => {
    const s = await setup();
    await s.start();
    await s.post("/tasks/complete", { taskId: (await s.task()).id });
    s.setNow(s.expiry - 1);

    await s.answer("roll_forward");

    expect(await s.task()).toMatchObject({ state: "done", day: "2026-11-23" });
    expect(s.carried()).toBe(0);
    expect(s.replies.map((r) => r.message.key)).toEqual([NOT_APPLIED]);
  });

  it("applies a redelivered answer once and reports it under one id", async () => {
    const s = await setup();
    await s.answer("roll_forward");
    await s.answer("roll_forward");
    expect(s.carried()).toBe(1);
    expect(new Set(s.replies.map((r) => r.id)).size).toBe(1);
  });

  it("ignores the answer of another user", async () => {
    const s = await setup();
    await s.answer("skip", "u2");
    expect((await s.task()).state).toBe("planned");
  });
});
