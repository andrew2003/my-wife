/** The committed photo wake-up with no accepted photo, and the button fallback (#1466). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createWakePorts } from "../src/wake-wiring";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before. Grace 15, photo window 10.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const DAY = "2026-11-24";
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);
const COMMIT = { "routine.wake.level": "commit" };

interface Options {
  settings?: Record<string, unknown>;
  /** null: ai gives no photo challenge (no vision model, or it refuses). */
  challenge?: null;
  noSender?: boolean;
  onAcceptUntil?: (until: Date) => void;
}

async function setup(options: Options = {}) {
  let settings: Record<string, unknown> = { ...COMMIT, ...options.settings };
  let now = at(0);
  let down = false;
  const events: EventEnvelope[] = [];
  const sent: string[] = [];
  const app = await createApp(config, {
    now: () => now,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    generateWakeChallenge: async (_u: string, _now: Date, until?: Date) => {
      if (until) options.onAcceptUntil?.(until);
      return options.challenge === null
        ? null
        : { challengeId: CID, key: "routine.wake_challenge.sink", params: {} };
    },
    ...(options.noSender
      ? {}
      : {
          sendPhotoRequest: async () => {
            if (down) throw new Error("chat down");
            sent.push("photo");
          },
        }),
    sendWakeMessage: async (_u, { button }) => {
      if (down) throw new Error("chat down");
      sent.push(button ? "button" : "plain");
    },
    sendReply: async () => undefined,
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const job = async (minutes: number) => {
    now = at(minutes);
    await app.runWakeJob(now);
    await app.runRoutineJob(now);
  };
  const post = async (minutes: number, url: string, payload: object) => {
    now = at(minutes);
    return (await app.inject({ method: "POST", url, headers: H, payload })).json();
  };
  const photo = (minutes: number) =>
    post(minutes, "/wake/photos", { challengeId: CID, sentAt: at(minutes).toISOString() });
  const lost = (minutes: number, sent?: number) =>
    post(minutes, "/wake/photos/failed", {
      challengeId: CID,
      ...(sent === undefined ? {} : { sentAt: at(sent).toISOString() }),
    });
  const press = (minutes: number) => post(minutes, "/wake/up", { day: DAY });
  const graded = (minutes: number, grade: string) =>
    post(minutes, "/events/photo-graded", {
      id: `g-${grade}-${minutes}`,
      type: "ai.photo_graded",
      occurredAt: at(minutes).toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { challengeId: CID, grade, gradedAt: at(minutes).toISOString() },
    });
  return {
    sent,
    ofType: (type: string) => events.filter((e) => e.type === type),
    today: async () =>
      (await app.inject({ method: "GET", url: "/wake/today", headers: H })).json().data.wake,
    job,
    photo,
    lost,
    press,
    graded,
    set: (s: Record<string, unknown>) => (settings = s),
    chatDown: (v: boolean) => (down = v),
    faults: () => events.filter((e) => e.type === "routine.late_detected"),
  };
}
type Flow = Awaited<ReturnType<typeof setup>>;

describe("committed photo wake-up: wake_late at wake time plus grace (table)", () => {
  const rows: [string, Options, (t: Flow) => Promise<unknown>, number][] = [
    ["no photo at all", {}, async (t) => t.job(0), 1],
    [
      "a photo in time and a pass",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(4, "pass");
      },
      0,
    ],
    [
      "a photo in time still waiting for its grade",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
      },
      0,
    ],
    [
      "a photo in time that our side could not check",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.lost(4);
      },
      0,
    ],
    [
      "unclear with time left and nothing further",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(4, "unclear");
      },
      1,
    ],
    [
      "unclear with exactly one minute left to retake",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(14, "unclear");
      },
      1,
    ],
    [
      "unclear reply with less than one minute left to retake",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(14.5, "unclear");
      },
      0,
    ],
    [
      "unclear reply after the deadline",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(16, "unclear");
      },
      0,
    ],
    [
      "unclear, then a pass within grace",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(4, "unclear");
        await t.photo(12);
        await t.graded(13, "pass");
      },
      0,
    ],
    [
      "unclear up to the retry cap, then a tap on the button that replaces the photo",
      { settings: { "routine.wake_nudge_max": 2 } },
      async (t) => {
        await t.job(0);
        await t.photo(2);
        await t.graded(3, "unclear");
        await t.photo(4);
        await t.graded(5, "unclear");
        await t.press(6);
      },
      0,
    ],
    [
      "a pass after the photo window but within grace",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(14);
        await t.graded(14, "pass");
      },
      0,
    ],
    [
      "a photo we failed to take in, reported with its send time",
      {},
      async (t) => {
        await t.job(0);
        await t.lost(4, 3);
      },
      0,
    ],
    [
      "a failure report for a photo sent after the window",
      {},
      async (t) => {
        await t.job(0);
        await t.lost(17, 17);
      },
      1,
    ],
    [
      "a photo in time that fails the check is not an accepted check-in",
      {},
      async (t) => {
        await t.job(0);
        await t.photo(3);
        await t.graded(4, "fail");
      },
      1,
    ],
    ["a challenge we sent late", {}, async (t) => t.job(8), 0],
    [
      "a challenge the chat never took",
      {},
      async (t) => {
        t.chatDown(true);
        await t.job(0);
      },
      0,
    ],
    ["no chat sender at all", { noSender: true }, async (t) => t.job(0), 0],
    [
      "committed only after the deadline",
      { settings: { "routine.committed_since.wake": at(20).toISOString() } },
      async (t) => t.job(0),
      0,
    ],
    [
      "a level below commit at the deadline gets no fault",
      { settings: { "routine.wake.level": "track" } },
      async (t) => t.job(0),
      0,
    ],
  ];

  it.each(rows)("%s", async (_name, options, run, faults) => {
    const t = await setup(options);
    await run(t);
    await t.job(16);
    await t.job(30);
    expect(t.faults()).toHaveLength(faults);
  });

  it("opens only past the grace, once, with the facts rules needs", async () => {
    const t = await setup();
    await t.job(0);
    await t.job(15);
    expect(t.faults()).toHaveLength(0);
    await t.job(17);
    await t.job(18);
    expect(t.faults().map((e) => e.payload)).toEqual([
      {
        routine: "wake",
        faultType: "wake_late",
        occurredAt: at(16).toISOString(),
        minutesLate: 16,
        weight: 2,
        checkinWindow: { from: at(0).toISOString(), to: at(15).toISOString() },
      },
    ]);
  });

  const passes: [string, (t: Flow) => Promise<unknown>, number, boolean][] = [
    ["14 minutes after wake time", async () => undefined, 14, true],
    [
      "after an unclear one",
      async (t) => {
        await t.photo(3);
        await t.graded(4, "unclear");
      },
      12,
      true,
    ],
  ];

  it.each(passes)(
    "records a pass %s with its real lateness",
    async (_name, before, minute, onTime) => {
      const t = await setup();
      await t.job(0);
      await before(t);
      await t.photo(minute);
      await t.graded(minute, "pass");
      expect(t.ofType("routine.wake_graded").at(-1)!.payload).toMatchObject({
        minutesLate: minute,
      });
      expect(await t.today()).toMatchObject({ minutesLate: minute, onTime });
      expect(t.faults()).toHaveLength(0);
    },
  );

  it("records a late retake truly, without a fault, after an unclear reply that left no time", async () => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await t.job(0);
    await t.photo(14);
    await t.graded(14.5, "unclear");
    await t.photo(20);
    await t.graded(21, "pass");
    await t.job(30);
    expect(await t.today()).toMatchObject({ minutesLate: 20, onTime: false });
    expect(t.faults()).toHaveLength(0);
  });

  it("takes photos up to the later of the window end and wake time plus grace", async () => {
    const t = await setup();
    await t.job(0);
    expect(await t.today()).toMatchObject({ expiresAt: at(15).toISOString() });
    expect((await t.photo(15)).data.accepted).toBe(true);
  });

  it("keeps the grace of the time the challenge was sent", async () => {
    const t = await setup();
    await t.job(0);
    t.set({ ...COMMIT, "routine.wake_grace_minutes": 60 });
    await t.job(17);
    expect(t.faults()).toHaveLength(1);
  });

  it("still judges the day after the service was busy past midnight", async () => {
    const t = await setup();
    await t.job(0);
    await t.job(24 * 60 - 30);
    expect(t.faults()).toHaveLength(1);
  });

  it("does not report a late photo twice", async () => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await t.job(0);
    await t.job(17);
    await t.photo(20);
    await t.graded(21, "pass");
    expect(t.faults()).toHaveLength(1);
  });

  it("blames a photo sent after the deadline even before its grade", async () => {
    const t = await setup({ settings: { "routine.wake_photo_window_minutes": 30 } });
    await t.job(0);
    await t.photo(20);
    await t.job(21);
    expect(t.faults()).toHaveLength(1);
  });
});

describe("the deadline is judged by whole minutes late, photo and button alike (#1472)", () => {
  // Grace 15: 15 whole minutes late is on time, 16 is late.
  const methods: [string, Options, (t: Flow, minute: number) => Promise<unknown>][] = [
    [
      "photo",
      {},
      async (t, minute) => {
        expect((await t.photo(minute)).data.accepted).toBe(minute < 16);
        await t.graded(minute, "pass");
      },
    ],
    ["button", { challenge: null }, async (t, minute) => t.press(minute)],
  ];
  const seconds = (s: number) => s / 60;
  const moments: [string, number, number][] = [
    ["06:15:00", 15, 0],
    ["06:15:40", 15 + seconds(40), 0],
    ["06:15:59", 15 + seconds(59), 0],
    ["06:16:00", 16, 1],
  ];
  const rows = methods.flatMap(([method, options, checkIn]) =>
    moments.map(([time, minute, faults]) => ({ method, options, checkIn, time, minute, faults })),
  );

  it.each(rows)("$method at $time: $faults fault(s)", async (row) => {
    const t = await setup(row.options);
    await t.job(0);
    // The job ticks between the wake time plus grace and the check-in.
    await t.job(Math.min(row.minute, 15 + seconds(30)));
    await row.checkIn(t, row.minute);
    await t.job(30);
    expect(t.faults()).toHaveLength(row.faults);
  });

  it.each(methods)(
    "%s: with no check-in, raises once when 16 whole minutes passed",
    async (_method, options) => {
      const t = await setup(options);
      await t.job(0);
      await t.job(15 + seconds(59));
      expect(t.faults()).toHaveLength(0);
      await t.job(17);
      await t.job(20);
      expect(t.faults().map((e) => e.payload)).toMatchObject([
        { minutesLate: 16, occurredAt: at(16).toISOString() },
      ]);
    },
  );

  it("records a photo at 06:15:40 as 15 minutes late and on time", async () => {
    const t = await setup();
    await t.job(0);
    await t.photo(15 + seconds(40));
    await t.graded(16, "pass");
    expect(await t.today()).toMatchObject({ minutesLate: 15, onTime: true });
    expect(t.faults()).toHaveLength(0);
  });

  it("asks ai to keep the challenge open past the last on-time minute", async () => {
    const asked: Date[] = [];
    const t = await setup({ onAcceptUntil: (d) => void asked.push(d) });
    await t.job(0);
    expect(asked).toEqual([at(17)]);
  });
});

describe("no vision model or ai refuses: the button fallback", () => {
  const rows: [string, (t: Flow) => Promise<unknown>, number][] = [
    ["a tap in time", async (t) => t.press(5), 0],
    ["no tap", async () => undefined, 1],
    ["a late tap", async (t) => t.press(25), 1],
  ];

  it.each(rows)("sends one button and judges it: %s", async (_name, run, faults) => {
    const t = await setup({ challenge: null });
    await t.job(0);
    await t.job(1);
    expect(t.sent).toEqual(["button"]);
    await run(t);
    await t.job(30);
    expect(t.faults()).toHaveLength(faults);
  });

  afterEach(() => void vi.unstubAllGlobals());

  const answers: [string, number, unknown, "refused" | null][] = [
    ["ai without a vision model", 201, { ok: true, data: { method: "button" } }, null],
    ["ai refusing", 403, { ok: false, error: "consent_required" }, "refused"],
  ];

  it.each(answers)("%s gives no photo challenge", async (_name, status, body, result) => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status }));
    const ports = createWakePorts({ aiUrl: () => "http://ai", notifyUrl: () => "http://notify" });
    await expect(ports.generateWakeChallenge("u1")).resolves.toBe(result);
  });
});
