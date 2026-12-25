/** The quick reasons of the late-night label are buttons on the reminder (spec 22 section 3, #1484). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Defaults: bedtime 23:00 local (UTC+7 = 16:00Z), quiet hours 23:00-06:30, expiry 24 hours.
const AFTER_BEDTIME = "2026-11-23T16:10:00.000Z";

interface Ask {
  questionId: string;
  kind: string;
  subjectRef: string;
  options: { value: string; labelKey: string }[];
  expiresAt: string;
  params: Record<string, string>;
}

async function setup(settings: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const replies: unknown[] = [];
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    sendCheckinReply: async (...args: unknown[]) => void replies.push(args),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const activity = (at: string) =>
    app.inject({ method: "POST", url: "/sleep/activity", headers: H, payload: { at } });
  const asks = () =>
    events.filter((e) => e.type === "ask.routine_checkin").map((e) => e.payload as Ask);
  const night = async () =>
    (await app.inject({ method: "GET", url: "/sleep/night?date=2026-11-23", headers: H })).json()
      .data.night;
  const tap = (questionId: string, value: string, userId = "u1") =>
    app.onReplyReceived({
      id: `reply-${questionId}-${value}`,
      type: "notify.reply_received",
      occurredAt: AFTER_BEDTIME,
      userId,
      schemaVersion: 1,
      payload: {
        questionId,
        sourceService: "schedule",
        kind: "routine_checkin",
        value,
        answeredAt: AFTER_BEDTIME,
        via: "chat",
      },
    } as EventEnvelope);
  return { app, events, replies, activity, asks, night, tap };
}

describe("late-night quick reasons", () => {
  it("asks the reminder once, with one button for each quick reason", async () => {
    const { activity, asks, events } = await setup();
    await activity(AFTER_BEDTIME);
    await activity("2026-11-23T16:40:00.000Z");

    expect(asks()).toHaveLength(1);
    expect(asks()[0]).toMatchObject({
      kind: "routine_checkin",
      subjectRef: "routine:sleep:late_night",
      options: [
        { value: "urgent_work", labelKey: "routine.late_night.reason.urgent_work" },
        { value: "cannot_sleep", labelKey: "routine.late_night.reason.cannot_sleep" },
      ],
      // The text says when, so it reads right after quiet hours too (local time).
      params: { messageKey: "routine.late_night_question", time: "23:10" },
    });
    expect(events.every((e) => parseEvent(e).success)).toBe(true);
    // One reminder: the question is that reminder, not a second message.
    expect(events.filter((e) => e.type === "routine.reminder_due")).toEqual([]);
    // A chat button carries the question id and the value in 64 bytes.
    for (const { value } of asks()[0]!.options) {
      expect(Buffer.byteLength(`${asks()[0]!.questionId}:${value}`)).toBeLessThanOrEqual(64);
    }
  });

  it("says the time in the user's time zone", async () => {
    const { activity, asks } = await setup({ "calendar.time_zone": "Asia/Tokyo" });
    await activity("2026-11-23T14:10:00.000Z"); // 23:10 in Tokyo
    expect(asks()[0]!.params.time).toBe("23:10");
  });

  it.each([
    // Asked in quiet hours: the time to answer starts when they end (06:30 local).
    ["the defaults", {}, "2026-11-24T23:30:00.000Z"],
    ["a shorter expiry setting", { "notify.question_expiry_hours": 2 }, "2026-11-24T01:30:00.000Z"],
    [
      "no quiet hours",
      { "notify.quiet_hours": { from: "00:00", to: "00:00" } },
      "2026-11-24T16:10:00.000Z",
    ],
  ])("stays open for the question expiry with %s", async (_name, settings, expiresAt) => {
    const { activity, asks } = await setup(settings);
    await activity(AFTER_BEDTIME);
    expect(asks()[0]!.expiresAt).toBe(expiresAt);
  });

  it.each(["urgent_work", "cannot_sleep"])("records %s on the night", async (reason) => {
    const { activity, asks, night, tap, events, replies } = await setup();
    await activity(AFTER_BEDTIME);
    const published = events.length;

    await tap(asks()[0]!.questionId, reason);

    expect((await night()).lateNightReason).toBe(reason);
    // Informational: no fault, no check-in, no further message.
    expect(events).toHaveLength(published);
    expect(replies).toEqual([]);
  });

  it.each([
    ["an unknown value", "done", "u1"],
    ["another user", "urgent_work", "u2"],
  ])("ignores a tap with %s", async (_name, value, userId) => {
    const { activity, asks, night, tap } = await setup();
    await activity(AFTER_BEDTIME);
    await tap(asks()[0]!.questionId, value, userId);
    expect((await night()).lateNightReason).toBeUndefined();
  });

  it("waives nothing: a committed bedtime is still missed after a reason", async () => {
    const { activity, asks, tap, events } = await setup({
      "routine.sleep.level": "commit",
      "routine.commit.sleep": { method: "web_activity", graceMinutes: 15 },
    });
    await activity("2026-11-23T16:00:00.000Z");
    await tap(asks()[0]!.questionId, "urgent_work");
    for (const minute of ["04", "08", "12", "16"])
      await activity(`2026-11-23T16:${minute}:00.000Z`);

    expect(events.filter((e) => e.type === "routine.late_detected")).toHaveLength(1);
  });
});
