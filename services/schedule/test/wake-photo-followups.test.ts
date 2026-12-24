/** Follow-ups of the committed photo wake-up (#1471). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryWakeStore } from "../src/wake";
import { createWakePorts } from "../src/wake-wiring";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before. Grace 15, photo window 10.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const DAY = "2026-11-24";
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);

interface Options {
  settings?: Record<string, unknown>;
  buttonFails?: boolean;
  onButton?: () => void;
  consent?: () => Promise<boolean>;
  generate?: (userId: string) => Promise<unknown>;
}

async function setup(options: Options = {}) {
  let now = at(0);
  const events: EventEnvelope[] = [];
  const sent: string[] = [];
  const wakeStore = createMemoryWakeStore();
  let settingsDown = false;
  const app = await createApp(config, {
    now: () => now,
    wakeStore,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => {
      if (settingsDown) throw new Error("identity down");
      return {
        "routine.wake.level": "commit",
        "routine.wake_nudge_max": 1,
        ...options.settings,
      };
    },
    generateWakeChallenge: (options.generate ??
      (async () => ({
        challengeId: CID,
        key: "routine.wake_challenge.sink",
        params: {},
      }))) as never,
    ...(options.consent ? { hasWakePhotoConsent: options.consent } : {}),
    sendPhotoRequest: async () => void sent.push("photo"),
    sendWakeMessage: async (_u, { button }) => {
      options.onButton?.();
      if (options.buttonFails) throw new Error("chat down");
      sent.push(button ? "button" : "plain");
    },
    sendReply: async (_u, m) => void sent.push(m.key),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const post = async (minutes: number, url: string, payload: object) => {
    now = at(minutes);
    return (await app.inject({ method: "POST", url, headers: H, payload })).json();
  };
  return {
    sent,
    wakeStore,
    settingsDown: () => void (settingsDown = true),
    job: async (minutes: number) => {
      now = at(minutes);
      const result = await app.runWakeJob(now);
      await app.runRoutineJob(now);
      return result;
    },
    photo: (minutes: number) =>
      post(minutes, "/wake/photos", { challengeId: CID, sentAt: at(minutes).toISOString() }),
    lost: (minutes: number, sentAt: number) =>
      post(minutes, "/wake/photos/failed", {
        challengeId: CID,
        sentAt: at(sentAt).toISOString(),
      }),
    refused: (minutes: number) =>
      post(minutes, "/wake/photos/refused", { challengeId: CID, reason: "limit_reached" }),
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
    today: async () => {
      const res = await app.inject({ method: "GET", url: "/wake/today", headers: H });
      return res.json().data.wake;
    },
    weekMark: async () => {
      const res = await app.inject({ method: "GET", url: "/routines", headers: H });
      const wake = res.json().data.routines.find((r: { id: string }) => r.id === "wake");
      return wake.week.find((w: { date: string }) => w.date === DAY).mark as string;
    },
    faults: () => events.filter((e) => e.type === "routine.late_detected"),
  };
}
type Flow = Awaited<ReturnType<typeof setup>>;

const unclearAt = async (t: Flow, minute: number) => {
  await t.job(0);
  await t.photo(minute);
  await t.graded(minute + 0.5, "unclear");
};

describe("the last unclear photo sends the I-am-up button (table)", () => {
  it("does not excuse the morning after one unclear photo at a cap of 1", async () => {
    const t = await setup();
    await unclearAt(t, 3);
    expect(t.sent).toContain("button");
    expect(t.wakeStore.get(CID)!.unclearExcused).toBeUndefined();
    await t.job(17);
    expect(t.faults()).toHaveLength(1);
    expect(t.faults()[0]!.payload).toMatchObject({ faultType: "wake_late", minutesLate: 16 });
  });

  // minute of the tap, wake faults
  const taps: [number, number][] = [
    [5, 0],
    [15.9, 0],
    [20, 1],
  ];
  it.each(taps)("tapped at minute %s gives %s faults", async (minute, faults) => {
    const t = await setup();
    await unclearAt(t, 3);
    await t.press(minute);
    await t.job(30);
    await t.job(40);
    expect(t.faults()).toHaveLength(faults);
  });

  it("asks for no other photo and no longer shows the photo prompt", async () => {
    const t = await setup();
    await unclearAt(t, 3);
    expect(t.sent.at(-1)).toBe("routine.wake_photo_limit");
    expect(t.sent).not.toContain("routine.wake_photo_unclear");
    expect((await t.photo(5)).data.accepted).toBe(false);
    expect(t.sent.at(-1)).toBe("routine.wake_photo_limit");
    expect(await t.today()).toBeNull();
  });

  it("marks the week from the tap, not from the photo it replaced", async () => {
    const t = await setup();
    await t.weekMark(); // stores the starter routines at wake time
    await unclearAt(t, 3);
    await t.press(5);
    await t.job(30);
    expect(await t.weekMark()).toBe("kept");
  });

  const excusedCases: [string, Options, number][] = [
    ["less than a minute is left to tap", {}, 14.2],
    ["the chat does not take the button", { buttonFails: true }, 3],
  ];
  it.each(excusedCases)("excuses the morning when %s", async (_name, options, minute) => {
    const t = await setup(options);
    await unclearAt(t, minute);
    await t.job(17);
    await t.job(30);
    expect(t.faults()).toHaveLength(0);
  });

  const paths: [string, (t: Flow) => Promise<unknown>][] = [
    ["an unclear grade", (t) => t.graded(4, "unclear")],
    ["the retry limit of ai", (t) => t.refused(4)],
  ];
  it.each(paths)("stays excused until the chat took the button, after %s", async (_n, close) => {
    const seen: (boolean | undefined)[] = [];
    const t: Flow = await setup({
      onButton: () => void seen.push(t.wakeStore.get(CID)!.unclearExcused),
    });
    await t.job(0);
    await t.photo(3);
    await close(t);
    // What a crash during the send would leave behind.
    expect(seen).toEqual([true]);
    expect(t.wakeStore.get(CID)!.unclearExcused).toBeUndefined();
  });

  it("excuses the morning when the settings fail before the button goes out", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    t.settingsDown();
    await t.refused(4);
    expect(t.sent).not.toContain("button");
    expect(t.wakeStore.get(CID)).toMatchObject({ closed: "unclear_limit", unclearExcused: true });
  });

  it("sends the button when ai reports its retry limit instead of a grade", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(3);
    await t.refused(4);
    await t.refused(4.5);
    expect(t.sent.filter((m) => m === "button")).toHaveLength(1);
    await t.job(17);
    expect(t.faults()).toHaveLength(1);
  });

  it("stays neutral when a photo lost on our side is reported after the button", async () => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await unclearAt(t, 3);
    await t.lost(5, 2);
    await t.job(17);
    await t.job(30);
    expect(t.faults()).toHaveLength(0);
  });
});

describe("an identity outage behind a refusal of ai", () => {
  afterEach(() => vi.unstubAllGlobals());

  const photoBody = {
    ok: true,
    data: {
      method: "photo",
      challengeId: CID,
      message: { key: "ai.wake.challenge.sink", params: {} },
    },
  };
  /** `ai` answers 403 once, then gives the photo challenge. */
  const aiRefusingOnce = () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () =>
      calls++ === 0
        ? new Response(JSON.stringify({ ok: false, error: "consent_required" }), { status: 403 })
        : new Response(JSON.stringify(photoBody), { status: 201 }),
    );
    return createWakePorts({ aiUrl: () => "http://ai", notifyUrl: () => "http://notify" })
      .generateWakeChallenge;
  };

  const outages: [string, () => Promise<boolean>][] = [
    [
      "schedule cannot read the consent either",
      async () => {
        throw new Error("identity down");
      },
    ],
    ["identity says the consent is given", async () => true],
  ];
  it.each(outages)("retries the photo request when %s", async (_name, consent) => {
    const t = await setup({ generate: aiRefusingOnce(), consent });
    expect((await t.job(0))!.failed).toEqual(["u1"]);
    expect(t.sent).toEqual([]);
    await t.job(1);
    expect(t.sent).toEqual(["photo"]);
  });

  it("sends the button when the consent is really not given", async () => {
    const t = await setup({ generate: aiRefusingOnce(), consent: async () => false });
    await t.job(0);
    expect(t.sent).toEqual(["button"]);
  });
});
