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
  let settingsReads = 0;
  let failWithdrawal = false;
  let gate: Promise<void> | undefined;
  const app = await createApp(config, {
    now: () => now,
    wakeStore,
    publish: async (e: EventEnvelope) => {
      if (failWithdrawal && e.type === "routine.late_withdrawn") throw new Error("bus down");
      if (e.type === "routine.late_detected") await gate;
      events.push(e);
    },
    readSettings: async () => {
      if (settingsDown) throw new Error("identity down");
      settingsReads++;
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
    withdrawals: () => events.filter((e) => e.type === "routine.late_withdrawn"),
    settingsReads: () => settingsReads,
    busDown: (v: boolean) => void (failWithdrawal = v),
    holdFault: () => {
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      return () => {
        gate = undefined;
        open();
      };
    },
    faults: () => events.filter((e) => e.type === "routine.late_detected"),
  };
}
type Flow = Awaited<ReturnType<typeof setup>>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const QUESTION = "routine.wake_quick_question";

/** The button replaced the photo after the retry limit; the photo window is long. */
async function fallback(options: Options = {}) {
  const t = await setup({
    ...options,
    settings: { "routine.wake_photo_window_minutes": 30, ...options.settings },
  });
  await t.job(0);
  await t.photo(3);
  await t.graded(3.5, "unclear");
  return t;
}

describe("the quick question beside the button fallback (spec 22 section 4.6)", () => {
  const replaced: [string, Options][] = [
    ["ai has no vision model", { generate: async () => null }],
    ["the consent is missing", { generate: async () => "refused", consent: async () => false }],
  ];
  it.each(replaced)("is sent once after the button when %s", async (_name, options) => {
    const t = await setup(options);
    await t.job(0);
    await t.job(1);
    expect(t.sent).toEqual(["button", QUESTION]);
  });

  it("is sent after the button of the retry limit", async () => {
    const t = await fallback();
    expect(t.sent.indexOf(QUESTION)).toBe(t.sent.indexOf("button") + 1);
    expect(t.sent.filter((m) => m === QUESTION)).toHaveLength(1);
  });

  const notReplaced: [string, Record<string, unknown>][] = [
    ["at track", { "routine.wake.level": "track" }],
    ["with the button method", { "routine.commit.wake": { method: "button" } }],
  ];
  it.each(notReplaced)("is not sent %s, where no photo was due", async (_name, settings) => {
    const t = await setup({ settings });
    await t.job(0);
    expect(t.sent).toEqual(["button"]);
  });

  it("is not sent when the chat did not take the button", async () => {
    const t = await setup({ generate: async () => null, buttonFails: true });
    await t.job(0);
    expect(t.sent).toEqual([]);
  });
});

describe("an in-time lost photo reported after the button fault (table)", () => {
  // button tap (null: none), report minute, send minute of the lost photo, withdrawals
  const cases: [string, number | null, number, number, number][] = [
    ["no tap, photo in time", null, 18, 2, 1],
    ["a late tap, photo in time", 20, 21, 2, 1],
    // In the grace, but the challenge had closed at minute 3.5: it was never to be checked (#1681).
    ["photo sent after the challenge closed", null, 18, 15.9, 0],
    ["photo sent after the grace", null, 18, 16, 0],
  ];
  it.each(cases)("%s", async (_name, tap, report, sent, count) => {
    const t = await fallback();
    await t.job(17);
    if (tap !== null) await t.press(tap);
    expect(t.faults()).toHaveLength(1);
    await t.lost(report, sent);
    await t.lost(report + 1, sent);
    await t.job(30);
    expect(t.faults()).toHaveLength(1);
    expect(t.withdrawals()).toHaveLength(count);
    if (count === 0) return;
    const { routine, faultType, occurredAt, minutesLate } = t.faults()[0]!.payload as never;
    expect(t.withdrawals()[0]!.payload).toEqual({ routine, faultType, occurredAt, minutesLate });
    expect(await t.weekMark()).toBe(tap === null ? "none" : "kept");
  });

  it("is retried when the bus did not take the withdrawal", async () => {
    const t = await fallback();
    await t.job(17);
    t.busDown(true);
    await t.lost(18, 2);
    t.busDown(false);
    await t.lost(19, 2);
    expect(t.withdrawals()).toHaveLength(1);
  });

  it("is taken back when the report arrives while the fault is going out", async () => {
    const t = await fallback();
    const open = t.holdFault();
    const job = t.job(17);
    await settle();
    const report = t.lost(17, 2);
    await settle();
    open();
    await Promise.all([job, report]);
    expect(t.faults()).toHaveLength(1);
    expect(t.withdrawals()).toHaveLength(1);
  });
});

describe("identity settings cannot be read when a lost photo is reported (#1471)", () => {
  it("excuses the button before any fault", async () => {
    const t = await fallback();
    t.settingsDown();
    expect(await t.lost(5, 2)).toMatchObject({ ok: true });
    expect(t.wakeStore.get(CID)).toMatchObject({ excused: true });
    await t.job(17);
    expect(t.faults()).toHaveLength(0);
  });

  it("takes back a fault already out", async () => {
    const t = await fallback();
    await t.job(17);
    t.settingsDown();
    expect(await t.lost(18, 2)).toMatchObject({ ok: true });
    expect(t.withdrawals()).toHaveLength(1);
  });

  it("keeps the fault when the lost photo was late", async () => {
    const t = await fallback();
    await t.job(17);
    t.settingsDown();
    await t.lost(18, 16);
    expect(t.withdrawals()).toHaveLength(0);
  });
});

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
    expect(t.sent).toEqual(["button", QUESTION]);
  });
});

describe("ai keeps refusing although identity shows the consent (#1471)", () => {
  const stubborn: Options = { generate: async () => "refused", consent: async () => true };
  // photo window, minutes of the runs, what went out
  const runs: [number, number[], string[]][] = [
    [10, [0, 1, 7.9], []],
    [10, [0, 1, 8.5], ["button", QUESTION]],
    [10, [0, 9, 9.5, 10], ["button", QUESTION]],
    [30, [0, 15, 27], []],
    [1, [0], ["button", QUESTION]],
  ];
  it.each(runs)("window %s, runs at %j", async (window, minutes, sent) => {
    const t = await setup({
      ...stubborn,
      settings: { "routine.wake_photo_window_minutes": window },
    });
    for (const minute of minutes) await t.job(minute);
    expect(t.sent).toEqual(sent);
  });

  it("makes no fault of a button that went out late", async () => {
    const t = await setup(stubborn);
    for (const minute of [0, 8.5, 17]) await t.job(minute);
    expect(t.faults()).toHaveLength(0);
  });
});

describe("which lost photos excuse a closed challenge (#1681, table)", () => {
  // Each closes the challenge on the photo sent at minute 3 and sends the button.
  const closers: [string, (t: Flow) => Promise<unknown>][] = [
    ["the last unclear grade", (t) => t.graded(3.5, "unclear")],
    ["the retry limit of ai", (t) => t.refused(3.5)],
  ];
  // send minute of the lost photo, whether it excuses
  const photos: [string, number, boolean][] = [
    ["sent before the closing photo", 2, true],
    ["sent with the closing photo", 3, true],
    ["sent while the closing photo was checked", 3.2, false],
    ["sent after the challenge closed", 5, false],
    ["sent after the grace", 16, false],
  ];
  const table = closers.flatMap(([name, close]) => photos.map((p) => [name, ...p, close] as const));
  const closedBy = async (close: (t: Flow) => Promise<unknown>) => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await t.job(0);
    await t.photo(3);
    await close(t);
    return t;
  };

  it.each(table)("closed by %s: a photo %s, reported before the fault", async (...row) => {
    const [, , sent, excuses, close] = row;
    const t = await closedBy(close);
    const answer = await t.lost(Math.max(sent, 4) + 0.5, sent);
    // Answered either way, so notify adds no resend request of its own.
    expect(answer).toEqual({ ok: true, data: { released: true } });
    await t.job(17);
    await t.job(30);
    expect(t.faults()).toHaveLength(excuses ? 0 : 1);
    expect(t.withdrawals()).toHaveLength(0);
    if (!excuses) expect(t.sent.at(-1)).toBe("routine.wake_photo_limit");
  });

  it.each(table)("closed by %s: a photo %s, reported after the fault", async (...row) => {
    const [, , sent, excuses, close] = row;
    const t = await closedBy(close);
    await t.job(17);
    await t.lost(18, sent);
    await t.lost(19, sent);
    expect(t.faults()).toHaveLength(1);
    expect(t.withdrawals()).toHaveLength(excuses ? 1 : 0);
  });

  // The limit is reported for a photo this service never heard of: it closes when we hear of it.
  const unheard: [string, number, number][] = [
    ["before", 2, 0],
    ["after", 5, 1],
  ];
  it.each(unheard)("closed with no photo held: one sent %s the close", async (_n, sent, faults) => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await t.job(0);
    await t.refused(4);
    await t.lost(6, sent);
    await t.job(17);
    expect(t.faults()).toHaveLength(faults);
  });

  it("drops a resend held on a challenge that an earlier photo closed", async () => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await t.job(0);
    await t.photo(2);
    await t.lost(2.5, 2);
    await t.photo(4);
    // The grade of the released photo, made before the resend was accepted.
    await t.graded(3.5, "unclear");
    await t.lost(5, 4);
    expect(t.wakeStore.get(CID)).toMatchObject({ state: "sent", receivedAt: null });
    expect(t.wakeStore.get(CID)!.lostPhotos).toEqual([]);
    expect(t.sent.at(-1)).toBe("routine.wake_photo_limit_excused");
  });
});
