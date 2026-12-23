/** The weekly review judges a wake photo with the grace of the wake routine (spec 22 section 1). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Wake 06:00 local (UTC+7) is 23:00Z the day before.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);
const CHALLENGE_ID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";

const card = (grace: number) => ({ "routine.commit.wake": { grace_minutes: grace } });

/** Sends the challenge and passes a photo `photo` minutes late; the settings may change after. */
async function reviewOfPhoto(
  photo: number,
  settings: Record<string, unknown>,
  later: Record<string, unknown> = settings,
) {
  let current = settings;
  let now = at(0);
  const app = await createApp(config, {
    now: () => now,
    publish: () => {},
    readSettings: async () => ({
      "routine.wake.level": "commit",
      "routine.wake_photo_window_minutes": 45,
      ...current,
    }),
    generateWakeChallenge: async () => ({
      challengeId: CHALLENGE_ID,
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async () => {},
    sendReply: async () => {},
  });
  const created = await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  await app.runWakeJob(now);
  now = at(photo);
  await app.inject({
    method: "POST",
    url: "/wake/photos",
    headers: H,
    payload: { challengeId: CHALLENGE_ID, sentAt: now.toISOString() },
  });
  await app.inject({
    method: "POST",
    url: "/events/photo-graded",
    headers: H,
    payload: {
      id: "graded-1",
      type: "ai.photo_graded",
      occurredAt: now.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { challengeId: CHALLENGE_ID, grade: "pass", gradedAt: now.toISOString() },
    },
  });
  current = later;
  const res = await app.inject({
    method: "GET",
    url: `/weeks/${created.json().data.week.id}/review`,
    headers: H,
  });
  expect(res.statusCode).toBe(200);
  return (res.json().data.review.notes.wentWell as { messageKey: string }[]).map(
    (n) => n.messageKey,
  );
}

const ON_TIME = "schedule.review.well.wake_on_time";

describe("wake time in the weekly review", () => {
  it("counts a photo 20 minutes late as on time when the card grace is 30", async () => {
    expect(await reviewOfPhoto(20, card(30))).toContain(ON_TIME);
  });

  it("counts it as late when the card grace is shorter than the global one", async () => {
    const settings = { ...card(10), "routine.wake_grace_minutes": 30 };
    expect(await reviewOfPhoto(20, settings)).not.toContain(ON_TIME);
  });

  it("keeps the grace in force when the challenge was sent", async () => {
    expect(await reviewOfPhoto(20, card(30), card(10))).toContain(ON_TIME);
  });
});
