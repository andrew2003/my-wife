/** One wake-up raises `wake_late` once, whichever path gets there first (#1479). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
// Wake 06:00 local (UTC+7) on 2026-11-24. Grace 15; the window is long so 06:16 is taken.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const DAY = "2026-11-24";
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);

async function setup(method: "photo" | "button" = "photo") {
  let now = at(0);
  let failures = 0;
  let held: Promise<void> | undefined;
  const raised: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => now,
    publish: async (e: EventEnvelope) => {
      if (e.type !== "routine.late_detected") return;
      const gate = held;
      held = undefined;
      await gate;
      if (failures > 0) {
        failures -= 1;
        throw new Error("bus down");
      }
      raised.push(e);
    },
    readSettings: async () => ({
      "routine.wake.level": "commit",
      "routine.wake_photo_window_minutes": 30,
    }),
    generateWakeChallenge: async () =>
      method === "button"
        ? null
        : { challengeId: CID, key: "routine.wake_challenge.sink", params: {} },
    sendPhotoRequest: async () => undefined,
    sendWakeMessage: async () => undefined,
    sendReply: async () => undefined,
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
    raised,
    job: async (minutes: number) => {
      now = at(minutes);
      await app.runWakeJob(now);
      await app.runRoutineJob(now);
    },
    photo: (minutes: number) =>
      post(minutes, "/wake/photos", { challengeId: CID, sentAt: at(minutes).toISOString() }),
    press: (minutes: number) => post(minutes, "/wake/up", { day: DAY }),
    graded: (minutes: number, grade: string) =>
      post(minutes, "/events/photo-graded", {
        id: `g-${grade}-${minutes}`,
        type: "ai.photo_graded",
        occurredAt: at(minutes).toISOString(),
        userId: "u1",
        schemaVersion: 1,
        payload: { challengeId: CID, grade, gradedAt: at(minutes).toISOString() },
      }),
    failNext: () => (failures = 1),
    /** The next `wake_late` publish waits until the returned function is called. */
    hold: () => {
      let release = () => {};
      held = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
  };
}
type Flow = Awaited<ReturnType<typeof setup>>;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Starts `second` while the publish of `first` is still on its way. */
async function overlap(
  t: Flow,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<void> {
  const release = t.hold();
  const running = first();
  await settle();
  const waiting = second();
  await settle();
  release();
  await Promise.all([running, waiting]);
}

describe("wake_late is published once per wake-up (table)", () => {
  const rows: [string, "photo" | "button", (t: Flow) => Promise<unknown>][] = [
    [
      "a late pass, then the job",
      "photo",
      async (t) => {
        await t.photo(16);
        await t.graded(16, "pass");
        await t.job(17);
      },
    ],
    [
      "the job, then a late pass",
      "photo",
      async (t) => {
        await t.job(17);
        await t.photo(18);
        await t.graded(19, "pass");
      },
    ],
    [
      "a late photo still waiting for its grade when the job runs",
      "photo",
      async (t) => {
        await t.photo(16);
        await t.job(17);
        await t.graded(18, "pass");
      },
    ],
    [
      "a late unclear photo, then a late pass",
      "photo",
      async (t) => {
        await t.photo(16);
        await t.graded(16, "unclear");
        await t.photo(16.5);
        await t.graded(16.5, "pass");
        await t.job(17);
      },
    ],
    [
      "the publish at the grade fails: the job retries it",
      "photo",
      async (t) => {
        await t.photo(16);
        t.failNext();
        await t.graded(16, "pass").catch(() => undefined);
        expect(t.raised).toHaveLength(0);
        await t.job(17);
      },
    ],
    [
      "the publish of the job fails: a late pass raises it",
      "photo",
      async (t) => {
        t.failNext();
        await t.job(17);
        expect(t.raised).toHaveLength(0);
        await t.photo(18);
        await t.graded(19, "pass");
      },
    ],
    [
      "a grade arrives while the job is publishing",
      "photo",
      async (t) => {
        await t.photo(16);
        await overlap(
          t,
          () => t.job(17),
          () => t.graded(17, "pass"),
        );
      },
    ],
    [
      "the job runs while the grade is publishing",
      "photo",
      async (t) => {
        await t.photo(16);
        await overlap(
          t,
          () => t.graded(17, "pass"),
          () => t.job(17),
        );
      },
    ],
    [
      "the publish under way fails while the other path waits",
      "photo",
      async (t) => {
        await t.photo(16);
        t.failNext();
        await overlap(
          t,
          () => t.graded(17, "pass").catch(() => undefined),
          () => t.job(17),
        );
      },
    ],
    [
      "a late tap arrives while the job is publishing",
      "button",
      async (t) => {
        await overlap(
          t,
          () => t.job(17),
          () => t.press(17),
        );
      },
    ],
    [
      "the publish of the button job fails: the next run retries it",
      "button",
      async (t) => {
        t.failNext();
        await t.job(17);
        await t.job(18);
      },
    ],
  ];

  it.each(rows)("%s", async (_name, method, run) => {
    const t = await setup(method);
    await t.job(0);
    await run(t);
    await t.job(20);
    await t.job(30);
    expect(t.raised).toHaveLength(1);
  });
});
