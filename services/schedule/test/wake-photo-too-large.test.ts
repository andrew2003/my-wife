/** A wake photo too large to grade excuses nothing (#1697, Q-0045). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryWakeStore } from "../src/wake";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before. Grace 15, photo window 10.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);

async function setup() {
  let now = at(0);
  const events: EventEnvelope[] = [];
  const wakeStore = createMemoryWakeStore();
  const app = await createApp(config, {
    now: () => now,
    wakeStore,
    publish: async (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({ "routine.wake.level": "commit" }),
    generateWakeChallenge: (async () => ({
      challengeId: CID,
      key: "routine.wake_challenge.sink",
      params: {},
    })) as never,
    sendPhotoRequest: async () => undefined,
    sendReply: async () => undefined,
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const post = (minutes: number, url: string, payload: object) => {
    now = at(minutes);
    return app.inject({ method: "POST", url, headers: H, payload });
  };
  const job = async (minutes: number) => {
    now = at(minutes);
    await app.runWakeJob(now);
  };
  await job(0);
  return {
    job,
    post,
    challenge: () => wakeStore.get(CID)!,
    photo: async (minutes: number) =>
      (
        await post(minutes, "/wake/photos", { challengeId: CID, sentAt: at(minutes).toISOString() })
      ).json().data.accepted as boolean,
    tooLarge: async (minutes: number, sent: number) =>
      (
        await post(minutes, "/wake/photos/refused", {
          challengeId: CID,
          reason: "photo_too_large",
          sentAt: at(sent).toISOString(),
        })
      ).json().data.recorded as boolean,
    lost: (minutes: number, sent: number) =>
      post(minutes, "/wake/photos/failed", { challengeId: CID, sentAt: at(sent).toISOString() }),
    graded: (minutes: number, grade: string) =>
      post(minutes, "/events/photo-graded", {
        id: `g-${grade}-${minutes}`,
        type: "ai.photo_graded",
        occurredAt: at(minutes).toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: CID, grade, gradedAt: at(minutes).toISOString() },
      }),
    faults: () =>
      events
        .filter((e) => e.type === "routine.late_detected")
        .map((e) => (e.payload as { minutesLate: number }).minutesLate),
  };
}
type Flow = Awaited<ReturnType<typeof setup>>;

/** A photo at `sent` that turns out too large, as schedule is told at `report`. */
async function oversize(t: Flow, sent: number, report = sent) {
  expect(await t.photo(sent)).toBe(true);
  expect(await t.tooLarge(report, sent)).toBe(true);
}

describe("a wake photo too large to grade", () => {
  // steps before the job at minute 16, expected `minutesLate` of the faults
  const cases: [string, (t: Flow) => Promise<void>, number[]][] = [
    ["in the grace, nothing after it", (t) => oversize(t, 5), [16]],
    ["twice in the grace", async (t) => (await oversize(t, 5), await oversize(t, 6)), [16]],
    ["after the grace", (t) => oversize(t, 15.9), [16]],
    [
      "then a smaller one passes in the grace",
      async (t) => {
        await oversize(t, 5);
        expect(await t.photo(7)).toBe(true);
        await t.graded(7.5, "pass");
      },
      [],
    ],
    [
      "then a smaller one fails in the grace",
      async (t) => {
        await oversize(t, 5);
        await t.photo(7);
        await t.graded(7.5, "fail");
      },
      [16],
    ],
    // Other causes of a lost photo keep their behaviour.
    [
      "after a photo we lost in the grace",
      async (t) => {
        await t.photo(3);
        await t.lost(3.5, 3);
        await oversize(t, 5);
      },
      [],
    ],
  ];
  it.each(cases)("%s", async (_name, steps, faults) => {
    const t = await setup();
    await steps(t);
    await t.job(16);
    await t.job(17);
    expect(t.faults()).toEqual(faults);
  });

  it("leaves the morning as if no photo had arrived", async () => {
    const t = await setup();
    await oversize(t, 5);
    expect(t.challenge()).toMatchObject({ state: "sent", receivedAt: null });
    expect(t.challenge()).not.toMatchObject({ excused: true });
    expect(t.challenge()).not.toHaveProperty("unchecked");
  });

  it("reported after the deadline is judged by the next run", async () => {
    const t = await setup();
    await t.photo(5);
    await t.job(16);
    expect(t.faults()).toEqual([]);
    await t.tooLarge(17, 5);
    await t.job(18);
    expect(t.faults()).toEqual([16]);
  });

  it("a report of another photo leaves the held one", async () => {
    const t = await setup();
    await t.photo(5);
    expect(await t.tooLarge(6, 4)).toBe(false);
    expect(t.challenge()).toMatchObject({ state: "received", receivedAt: at(5).toISOString() });
  });

  it("changes nothing on a graded challenge", async () => {
    const t = await setup();
    await t.photo(5);
    await t.graded(6, "pass");
    expect(await t.tooLarge(7, 5)).toBe(false);
    expect(t.challenge()).toMatchObject({ state: "graded", grade: "pass" });
  });

  it("needs the send time of the photo", async () => {
    const t = await setup();
    const res = await t.post(5, "/wake/photos/refused", {
      challengeId: CID,
      reason: "photo_too_large",
    });
    expect(res.statusCode).toBe(400);
  });
});
