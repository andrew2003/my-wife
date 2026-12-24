/** A grade event that schedule consumes after notify released the photo (#1650). */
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
  let chatDown = false;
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
    sendReply: async (_u, m) => {
      if (chatDown) throw new Error("chat down");
      replies.push(m.key);
    },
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
    /** `made`: the minute ai graded, when schedule consumes the event later. */
    graded: (minutes: number, grade: string, made = minutes) =>
      post(minutes, "/events/photo-graded", {
        id: `g-${grade}-${minutes}`,
        type: "ai.photo_graded",
        occurredAt: at(minutes).toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: CID, grade, gradedAt: at(made).toISOString() },
      }),
    holdSettings: () => {
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      return () => {
        gate = undefined;
        open();
      };
    },
    chatDown: (v: boolean) => (chatDown = v),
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

/** The fail or unclear grade of photo 1 was made at minute 3; schedule consumes it afterwards. */
async function releasedBeforeGrade(settings: Record<string, unknown> = {}) {
  const t = await setup(settings);
  await t.job(0);
  await t.photo(3);
  await t.lost(4);
  t.replies.length = 0;
  const challenge = () => t.wakeStore.get(CID)!;
  return { ...t, challenge };
}

describe("a grade consumed after its photo was released", () => {
  it("settles the challenge as failed and takes back the excuse of that release", async () => {
    const t = await releasedBeforeGrade();
    expect((await t.graded(5, "fail", 3)).json().data.result).toBe("applied");
    expect(t.challenge()).toMatchObject({ state: "graded", grade: "fail" });
    expect(t.challenge().excused).toBeUndefined();
    expect(t.replies).toEqual(["routine.wake_photo_failed"]);
    await t.job(20);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
  });

  it("judges the morning again when the wake job had already passed it over", async () => {
    const t = await releasedBeforeGrade();
    await t.job(20);
    expect(t.ofType("routine.late_detected")).toHaveLength(0);
    await t.graded(21, "fail", 3);
    await t.job(22);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
  });

  it("applies to the released photo when a resend is already held", async () => {
    const t = await releasedBeforeGrade();
    await t.photo(6);
    await t.graded(7, "fail", 3);
    expect(t.challenge()).toMatchObject({
      state: "graded",
      grade: "fail",
      receivedAt: at(3).toISOString(),
    });
    expect(t.challenge().excused).toBeUndefined();
  });

  it("applies to the released photo when the resend was sent before it was graded", async () => {
    const t = await setup();
    await t.job(0);
    // Two photos sent together; the second is handed over after the first was released.
    await t.photo(3);
    await t.lost(4);
    await t.photo(5, 3);
    await t.graded(6, "fail", 3.5);
    expect(t.wakeStore.get(CID)).toMatchObject({ state: "graded", grade: "fail" });
    expect(t.wakeStore.get(CID)!.excused).toBeUndefined();
    await t.job(20);
    expect(t.ofType("routine.late_detected")).toHaveLength(1);
  });

  it.each([
    ["the chat failed after the first report", true],
    ["the first answer was lost", false],
  ])("takes back the excuse of a release reported twice: %s", async (_name, chatDown) => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    t.chatDown(chatDown);
    expect((await t.lost(4)).statusCode).toBe(chatDown ? 500 : 200);
    t.chatDown(false);
    await t.lost(5, 3);
    await t.graded(6, "fail", 3);
    expect(t.wakeStore.get(CID)).toMatchObject({ state: "graded", grade: "fail" });
    expect(t.wakeStore.get(CID)!.excused).toBeUndefined();
  });

  it("keeps the excuse another lost photo earned", async () => {
    const t = await releasedBeforeGrade();
    await t.photo(6);
    await t.lost(7);
    // The grade of the second photo: the first one stays lost.
    await t.graded(8, "fail", 6);
    expect(t.challenge()).toMatchObject({ state: "graded", grade: "fail", excused: true });
  });

  it("keeps the excuse of a request we sent late", async () => {
    const t = await setup();
    await t.job(8);
    await t.photo(9);
    await t.lost(10);
    await t.graded(11, "fail", 9);
    expect(t.wakeStore.get(CID)).toMatchObject({ state: "graded", excused: true });
  });

  it("records the send time of a released photo that passed", async () => {
    const t = await releasedBeforeGrade();
    await t.photo(6);
    await t.graded(7, "pass", 3);
    expect(t.challenge()).toMatchObject({ state: "graded", receivedAt: at(3).toISOString() });
    expect(t.ofType("routine.wake_graded")[0]!.payload).toMatchObject({
      wakeTime: at(3).toISOString(),
      // A morning excused by the release stays on time.
      minutesLate: 0,
    });
    expect(t.ofType("routine.late_detected")).toHaveLength(0);
  });

  it("leaves a grade made after the resend to the resend", async () => {
    const t = await releasedBeforeGrade();
    await t.photo(6);
    await t.graded(7, "pass");
    expect(t.challenge()).toMatchObject({ state: "graded", receivedAt: at(6).toISOString() });
  });

  it("is applied once", async () => {
    const t = await releasedBeforeGrade();
    await t.graded(5, "unclear", 3);
    expect((await t.graded(6, "unclear", 3)).json().data.result).toBe("ignored");
    expect(t.challenge().unclearCount).toBe(1);
  });
});

describe("the unclear count after a released photo", () => {
  const two = { "routine.wake_nudge_max": 2 };

  it("states the limit instead of asking for a photo ai will not take", async () => {
    const t = await releasedBeforeGrade(two);
    await t.graded(5, "unclear", 3);
    await t.photo(6);
    await t.graded(7, "unclear");
    expect(t.challenge()).toMatchObject({ unclearCount: 2, closed: "unclear_limit" });
    expect(t.replies.at(-1)).toBe("routine.wake_photo_limit_excused");
  });

  it("counts the released photo without dropping the resend being checked", async () => {
    const t = await releasedBeforeGrade(two);
    await t.photo(6);
    t.replies.length = 0;
    await t.graded(7, "unclear", 3);
    expect(t.challenge()).toMatchObject({ state: "received", unclearCount: 1 });
    expect(t.replies).toEqual([]);
    await t.graded(8, "unclear");
    expect(t.challenge()).toMatchObject({ state: "sent", unclearCount: 2 });
  });
});
