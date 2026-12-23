/** The wake banner, week marks and day block judge a challenge with the grace it was sent with. */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Tuesday 2026-11-24, wake 06:00 local (UTC+7).
const DATE = "2026-11-24";
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);
const CHALLENGE_ID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";

const card = (grace: number) => ({ "routine.commit.wake": { grace_minutes: grace } });

/** An app where the wake challenge of the day was sent at wake time with `settings`. */
async function sentChallenge(settings: Record<string, unknown>, storeRoutines = true) {
  let current = settings;
  let now = at(-24 * 60);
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
  const get = async (url: string) => {
    const res = await app.inject({ method: "GET", url, headers: H });
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: H, payload });
  // The starter routines are stored the day before, so the day counts. Once stored, their card
  // is edited through the routine route and the settings key no longer counts.
  if (storeRoutines) await get("/routines");
  // The wake job runs for users with a week.
  await post("/weeks", { firstDay: "2026-11-23" });
  now = at(0);
  await app.runWakeJob(now);
  return {
    post,
    setNow: (minutes: number) => void (now = at(minutes)),
    setSettings: (s: Record<string, unknown>) => void (current = s),
    setCardGrace: async (graceMinutes: number) => {
      const res = await app.inject({
        method: "PUT",
        url: "/routines/wake",
        headers: H,
        payload: { commit: { graceMinutes } },
      });
      expect(res.statusCode).toBe(200);
    },
    /** Passes a photo sent `minutes` after the wake time. */
    photo: async (minutes: number) => {
      now = at(minutes);
      await post("/wake/photos", { challengeId: CHALLENGE_ID, sentAt: now.toISOString() });
      await post("/events/photo-graded", {
        id: "graded-1",
        type: "ai.photo_graded",
        occurredAt: now.toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: CHALLENGE_ID, grade: "pass", gradedAt: now.toISOString() },
      });
    },
    onTime: async () => (await get("/wake/today")).wake.onTime as boolean | null,
    mark: async () => {
      const routines = (await get("/routines")).routines as Array<{
        id: string;
        week: Array<{ date: string; mark: string }>;
      }>;
      return routines.find((r) => r.id === "wake")!.week.find((d) => d.date === DATE)!.mark;
    },
    blockState: async () =>
      (await get(`/timetable-rows/day/${DATE}`)).blocks[0].occurrence.state as string,
  };
}

describe("wake views keep the grace in force when the challenge was sent", () => {
  it("shows a photo 20 minutes late on time when the card is later set to 10", async () => {
    const t = await sentChallenge(card(30));
    await t.photo(20);
    await t.setCardGrace(10);
    expect(await t.onTime()).toBe(true);
    expect(await t.mark()).toBe("kept");
  });

  it("shows it late when the card is later raised from 10 to 30", async () => {
    const t = await sentChallenge(card(10));
    await t.photo(20);
    await t.setCardGrace(30);
    expect(await t.onTime()).toBe(false);
    expect(await t.mark()).toBe("late");
  });

  it("does not mark a morning late while the grace of the challenge still runs", async () => {
    const t = await sentChallenge(card(30));
    await t.setCardGrace(10);
    t.setNow(20);
    expect(await t.mark()).toBe("none");
    t.setNow(40);
    expect(await t.mark()).toBe("late");
  });

  it("keeps the day block missed when its deadline fell after tracking began", async () => {
    const t = await sentChallenge(card(30), false);
    await t.post("/timetable-rows", {
      start: "06:00",
      end: "06:15",
      name: "Wake up",
      type: "routine_block",
      monitored: false,
      repeatDays: ["tuesday"],
    });
    // Tracked from 06:20: after a 10 minute deadline, before the 30 minute one.
    t.setSettings({ ...card(10), "routine.tracked_since.wake": at(20).toISOString() });
    t.setNow(60);
    expect(await t.blockState()).toBe("missed");
  });
});
