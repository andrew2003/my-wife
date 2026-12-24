/** The cases left around a released or refused wake photo (#1644). */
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

async function setup(settings: Record<string, unknown> = {}) {
  let now = at(0);
  let gate: Promise<void> | undefined;
  let failWithdrawal = false;
  let broken = false;
  const events: EventEnvelope[] = [];
  const replies: string[] = [];
  const wakeStore = createMemoryWakeStore();
  const app = await createApp(config, {
    now: () => now,
    wakeStore,
    publish: async (e: EventEnvelope) => {
      if (failWithdrawal && e.type === "routine.late_withdrawn") throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => {
      await gate;
      if (broken) throw new Error("identity down");
      return { "routine.wake.level": "commit", ...settings };
    },
    generateWakeChallenge: async () => ({
      challengeId: CID,
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async () => undefined,
    sendReply: async (_u, m) => void replies.push(m.key),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const post = async (minutes: number, url: string, payload: object) => {
    now = at(minutes);
    return app.inject({ method: "POST", url, headers: H, payload });
  };
  return {
    replies,
    wakeStore,
    job: async (minutes: number) => {
      now = at(minutes);
      await app.runWakeJob(now);
    },
    photo: async (minutes: number, sent = minutes) =>
      (
        await post(minutes, "/wake/photos", { challengeId: CID, sentAt: at(sent).toISOString() })
      ).json(),
    lost: (minutes: number, sent?: number) =>
      post(minutes, "/wake/photos/failed", {
        challengeId: CID,
        ...(sent === undefined ? {} : { sentAt: at(sent).toISOString() }),
      }),
    refused: (minutes: number, reason: string) =>
      post(minutes, "/wake/photos/refused", { challengeId: CID, reason }),
    graded: (minutes: number, grade: string) =>
      post(minutes, "/events/photo-graded", {
        id: `g-${grade}-${minutes}`,
        type: "ai.photo_graded",
        occurredAt: at(minutes).toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: CID, grade, gradedAt: at(minutes).toISOString() },
      }),
    holdSettings: () => {
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      return () => {
        gate = undefined;
        open();
      };
    },
    busDown: (v: boolean) => (failWithdrawal = v),
    failSettings: () => {
      broken = true;
      return () => {
        broken = false;
      };
    },
    ofType: (type: string) => events.filter((e) => e.type === type),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a grade that arrives while a release is running", () => {
  it("is not overwritten", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    // A challenge kept without its grace makes the release read the settings.
    delete t.wakeStore.get(CID)!.graceMinutes;
    const open = t.holdSettings();
    const release = t.lost(4);
    await settle();
    const grade = t.graded(4, "pass");
    await settle();
    open();
    await Promise.all([release, grade]);
    expect(t.wakeStore.get(CID)).not.toMatchObject({ state: "sent", grade: "pass" });
  });
});

describe("a photo refused because of the user", () => {
  it("leaves the challenge waiting with the reason, and takes a later photo", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    const res = await t.refused(3, "consent_required");
    expect(res.json()).toMatchObject({ ok: true, data: { recorded: true } });
    expect(t.wakeStore.get(CID)).toMatchObject({
      state: "sent",
      refused: "consent_required",
      receivedAt: null,
    });
    expect((await t.photo(5)).data.accepted).toBe(true);
    expect(t.replies).not.toContain("routine.wake_photo_pending");
    expect(t.wakeStore.get(CID)!.refused).toBeUndefined();
  });

  it("does not excuse the morning", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.refused(3, "consent_required");
    await t.job(17);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
  });

  it("at the unclear limit closes the challenge", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.refused(3, "limit_reached");
    expect((await t.photo(5)).data.accepted).toBe(false);
    expect(t.replies.at(-1)).toBe("routine.wake_photo_limit_excused");
  });

  // send minute of the refused photo, wake faults
  const atLimit: [string, number, number][] = [
    ["sent in time: our side takes no other attempt", 3, 0],
    ["sent in the last minute of the grace", 15.9, 0],
    ["sent after the grace", 16, 1],
  ];
  it.each(atLimit)("at the retry limit of ai, %s", async (_name, minute, faults) => {
    const t = await setup({ "routine.wake_photo_window_minutes": 30 });
    await t.job(0);
    await t.photo(minute);
    await t.refused(minute, "limit_reached");
    await t.job(17);
    await t.job(30);
    expect(t.ofType("routine.late_detected")).toHaveLength(faults);
  });

  it("with an unusable key waits for another photo and excuses nothing", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    const res = await t.refused(3, "key_unusable");
    expect(res.json()).toMatchObject({ data: { recorded: true } });
    expect(t.wakeStore.get(CID)).toMatchObject({
      state: "sent",
      refused: "key_unusable",
      receivedAt: null,
    });
    await t.job(17);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
  });

  // send minute, refusal reason, withdrawals of the fault raised before the photo was heard of
  const afterFault: [string, number, string, number][] = [
    ["the retry limit, photo in time", 14, "limit_reached", 1],
    ["the retry limit, photo after the grace", 16, "limit_reached", 0],
    ["a refused consent", 14, "consent_required", 0],
    ["an unusable key", 14, "key_unusable", 0],
  ];
  it.each(afterFault)("after the fault went out, %s", async (_name, sent, reason, count) => {
    const t = await setup({ "routine.wake_photo_window_minutes": 30 });
    await t.job(0);
    await t.job(17);
    await t.photo(18, sent);
    await t.refused(19, reason);
    await t.refused(20, reason);
    expect(t.ofType("routine.late_withdrawn")).toHaveLength(count);
  });

  it("withdraws on the next report when the first one could not be announced", async () => {
    const t = await setup();
    await t.job(0);
    await t.job(17);
    await t.photo(18, 14);
    t.busDown(true);
    expect((await t.refused(19, "limit_reached")).statusCode).toBe(500);
    t.busDown(false);
    await t.refused(20, "limit_reached");
    expect(t.ofType("routine.late_withdrawn")).toHaveLength(1);
  });

  it("is not asked for again when it is then reported lost", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.refused(3, "limit_reached");
    const res = await t.lost(4, 3);
    expect(res.json()).toMatchObject({ data: { released: true } });
    expect(t.replies).not.toContain("routine.wake_photo_retry");
    expect(t.replies.at(-1)).toBe("routine.wake_photo_limit_excused");
  });

  it("counts an unclear grade delivered again after a failure once", async () => {
    const t = await setup({ "routine.wake_nudge_max": 2 });
    await t.job(0);
    await t.photo(3);
    const open = t.failSettings();
    expect((await t.graded(4, "unclear")).statusCode).toBe(500);
    open();
    await t.graded(5, "unclear");
    expect(t.wakeStore.get(CID)).toMatchObject({ unclearCount: 1 });
    expect(t.wakeStore.get(CID)!.closed).toBeUndefined();
    expect(t.replies.at(-1)).toBe("routine.wake_photo_unclear");
  });

  it("does not touch a graded challenge", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.graded(4, "pass");
    const res = await t.refused(5, "consent_required");
    expect(res.json()).toMatchObject({ data: { recorded: false } });
    expect(t.wakeStore.get(CID)).toMatchObject({ state: "graded", grade: "pass" });
  });

  const invalid: [string, object, Record<string, string>, number][] = [
    ["no user", { challengeId: CID, reason: "consent_required" }, {}, 401],
    ["an unknown reason", { challengeId: CID, reason: "other" }, H, 400],
    [
      "another user's challenge",
      { challengeId: CID, reason: "limit_reached" },
      { "x-user-id": "u2" },
      404,
    ],
  ];
  it.each(invalid)("is rejected with %s", async (_name, payload, headers, status) => {
    const app = await createApp(config, { readSettings: async () => ({}) });
    const res = await app.inject({ method: "POST", url: "/wake/photos/refused", headers, payload });
    expect(res.statusCode).toBe(status);
  });
});

describe("the last unclear photo", () => {
  const cap = { "routine.wake_nudge_max": 2, "routine.wake_photo_window_minutes": 30 };
  // minute of the second photo, reply after it
  const rows: [string, number, string][] = [
    ["in time: the morning does not count as late", 6, "routine.wake_photo_limit_excused"],
    ["after the grace: no such promise", 20, "routine.wake_photo_limit"],
  ];

  it.each(rows)("%s, and no other photo is asked for", async (_name, minute, reply) => {
    const t = await setup(cap);
    await t.job(0);
    await t.photo(3);
    await t.graded(4, "unclear");
    expect(t.replies.at(-1)).toBe("routine.wake_photo_unclear");
    await t.photo(minute);
    await t.graded(minute + 1, "unclear");
    expect(t.replies.at(-1)).toBe(reply);
    expect((await t.photo(minute + 2)).data.accepted).toBe(false);
    expect(t.replies.at(-1)).toBe(reply);
  });
});

describe("a wake fault raised before a lost photo is reported", () => {
  const withdrawn = {
    routine: "wake",
    faultType: "wake_late",
    occurredAt: at(16).toISOString(),
    minutesLate: 16,
  };
  // send time of the lost photo, withdrawals, a photo graded `fail` before the fault
  const rows: [string, number, number, boolean?][] = [
    ["sent in time", 3, 1],
    ["sent in the last minute of the grace", 15.9, 1],
    ["sent after the grace", 16, 0],
    ["sent in time, after another photo failed the check", 2, 0, true],
  ];

  it.each(rows)("%s: %s", async (_name, sent, count, failedFirst) => {
    const t = await setup({ "routine.wake_photo_window_minutes": 30 });
    await t.job(0);
    if (failedFirst) {
      await t.photo(3);
      await t.graded(4, "fail");
    }
    await t.job(17);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
    await t.lost(18, sent);
    await t.lost(19, sent);
    await t.job(20);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
    expect(t.ofType("routine.late_withdrawn").map((e) => e.payload)).toEqual(
      count ? [withdrawn] : [],
    );
  });

  it("is withdrawn by the next report when the first one could not be announced", async () => {
    const t = await setup();
    await t.job(0);
    await t.job(17);
    t.busDown(true);
    expect((await t.lost(18, 3)).statusCode).toBe(500);
    t.busDown(false);
    await t.lost(19, 3);
    expect(t.ofType("routine.late_withdrawn")).toHaveLength(1);
  });

  const late: [string, string, number][] = [
    ["a pass", "pass", 1],
    ["a fail", "fail", 0],
  ];
  it.each(late)("an in-time photo reported late and graded %s", async (_name, grade, count) => {
    const t = await setup();
    await t.job(0);
    await t.job(17);
    await t.photo(18, 14);
    await t.graded(19, grade);
    expect(t.ofType("routine.late_withdrawn")).toHaveLength(count);
  });

  it("is not withdrawn for the photo that failed the check", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.graded(4, "fail");
    await t.job(17);
    await t.lost(18, 3);
    expect(t.ofType("routine.late_withdrawn")).toHaveLength(0);
  });

  it("is not announced when no fault was raised", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.lost(4);
    await t.job(17);
    await t.lost(18, 3);
    expect(t.ofType("routine.late_withdrawn")).toHaveLength(0);
  });
});
