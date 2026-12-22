/** Wake message, I-am-up button and the missed button check-in (spec 22 sections 1 and 3, #1457). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
// Wake 06:00 local (UTC+7) on 2026-11-24 is 23:00Z the day before.
const WAKE_MS = Date.parse("2026-11-23T23:00:00.000Z");
const DAY = "2026-11-24";
const at = (minutes: number) => new Date(WAKE_MS + minutes * 60_000);

const BUTTON = { method: "button", grace_minutes: 15, fault_weight: 3 };
const level = (l: string, method?: string) => ({
  "routine.wake.level": l,
  ...(method ? { "routine.commit.wake": { ...BUTTON, method } } : {}),
});

interface Sent {
  kind: "button" | "plain" | "photo";
  key: string;
  day?: string;
}

async function setup(initial: Record<string, unknown>) {
  let settings = initial;
  const events: EventEnvelope[] = [];
  const sent: Sent[] = [];
  const replies: { key: string; params: Record<string, unknown> }[] = [];
  let now = at(0);
  let down = false;
  const app = await createApp(config, {
    now: () => now,
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    generateWakeChallenge: async () => ({
      challengeId: "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11",
      key: "routine.wake_challenge.sink",
      params: {},
    }),
    sendPhotoRequest: async (_u, message) => void sent.push({ kind: "photo", key: message.key }),
    sendWakeMessage: async (_u, { message, day, button }) => {
      if (down) throw new Error("chat down");
      sent.push({ kind: button ? "button" : "plain", key: message.key, day });
    },
    sendReply: async (_u, message) =>
      void replies.push({ key: message.key, params: message.params }),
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
  const press = async (minutes: number, day = DAY) => {
    now = at(minutes);
    const res = await app.inject({
      method: "POST",
      url: "/wake/up",
      headers: H,
      payload: { day },
    });
    return res.json();
  };
  return {
    app,
    events,
    sent,
    replies,
    job,
    press,
    set: (s: Record<string, unknown>) => (settings = s),
    chatDown: (v: boolean) => (down = v),
    faults: () => events.filter((e) => e.type === "routine.late_detected"),
    checkins: () => events.filter((e) => e.type === "routine.checkin_recorded"),
  };
}

describe("what goes out at wake time (table)", () => {
  const rows: [string, Record<string, unknown>, Sent[]][] = [
    ["off sends nothing", level("off"), []],
    [
      "remind sends a plain message",
      level("remind"),
      [{ kind: "plain", key: "routine.wake_reminder", day: DAY }],
    ],
    [
      "remind with the button method is still plain",
      level("remind", "button"),
      [{ kind: "plain", key: "routine.wake_reminder", day: DAY }],
    ],
    [
      "track sends the button",
      level("track"),
      [{ kind: "button", key: "routine.wake_up", day: DAY }],
    ],
    [
      "track with the photo method sends the button",
      level("track", "photo_challenge"),
      [{ kind: "button", key: "routine.wake_up", day: DAY }],
    ],
    [
      "commit with the button method sends the button",
      level("commit", "button"),
      [{ kind: "button", key: "routine.wake_up", day: DAY }],
    ],
    [
      "commit with the photo method asks for the photo",
      level("commit", "photo_challenge"),
      [{ kind: "photo", key: "routine.wake_challenge.sink" }],
    ],
    [
      "commit with a stored web_activity method falls back to the photo",
      level("commit", "web_activity"),
      [{ kind: "photo", key: "routine.wake_challenge.sink" }],
    ],
  ];

  it.each(rows)("%s, once", async (_name, settings, expected) => {
    const t = await setup(settings);
    await t.job(-1);
    expect(t.sent).toEqual([]);
    await t.job(0);
    await t.job(1);
    expect(t.sent).toEqual(expected);
  });

  it("uses the weekend wake time on a weekend", async () => {
    const t = await setup({ ...level("track"), "routine.weekend.wake_time": "08:00" });
    // Saturday 2026-11-28: 06:00 local is 4 days after the base instant.
    const saturday = 4 * 24 * 60;
    await t.job(saturday);
    expect(t.sent).toEqual([]);
    await t.job(saturday + 120);
    expect(t.sent).toHaveLength(1);
  });

  it("retries a message the chat did not take, and blames nobody for it", async () => {
    const t = await setup(level("commit", "button"));
    t.chatDown(true);
    await t.job(0);
    await t.job(20);
    expect(t.faults()).toHaveLength(0);
    expect(t.sent).toEqual([]);
  });
});

describe("the I-am-up check-in (table)", () => {
  const rows: [string, Record<string, unknown>, number | null, number][] = [
    // name, settings, minute of the press (null: none), expected wake_late faults
    ["commit, pressed inside the grace", level("commit", "button"), 10, 0],
    ["commit, pressed at the deadline", level("commit", "button"), 15, 0],
    ["commit, pressed after the deadline", level("commit", "button"), 20, 1],
    ["commit, never pressed", level("commit", "button"), null, 1],
    ["track, pressed late", level("track"), 40, 0],
    ["track, never pressed", level("track"), null, 0],
    ["remind, never pressed", level("remind"), null, 0],
    ["off, never pressed", level("off"), null, 0],
  ];

  it.each(rows)("%s", async (_name, settings, pressAt, faults) => {
    const t = await setup(settings);
    await t.job(0);
    if (pressAt !== null && pressAt <= 15) await t.press(pressAt);
    await t.job(16);
    if (pressAt !== null && pressAt > 15) await t.press(pressAt);
    await t.job(60);
    await t.job(24 * 60 + 30);
    const today = t
      .faults()
      .filter((e) => (e.payload as { minutesLate: number }).minutesLate < 600);
    expect(today.filter((e) => e.id.endsWith(DAY))).toHaveLength(faults);
  });

  it("describes a missed wake-up with the facts rules needs", async () => {
    const t = await setup(level("commit", "button"));
    await t.job(0);
    await t.job(16);
    await t.job(17);
    expect(t.faults()).toHaveLength(1);
    expect(t.faults()[0]!.payload).toEqual({
      routine: "wake",
      faultType: "wake_late",
      // occurredAt minus minutesLate is the wake time.
      occurredAt: at(16).toISOString(),
      minutesLate: 16,
      weight: 3,
      checkinWindow: { from: at(0).toISOString(), to: at(15).toISOString() },
    });
  });

  it("records the check-in with its lateness and answers in chat, keeping the first press", async () => {
    const t = await setup(level("commit", "button"));
    await t.job(0);
    expect(await t.press(3)).toMatchObject({ ok: true, data: { recorded: true } });
    expect(await t.press(9)).toMatchObject({ ok: true, data: { recorded: false } });
    expect(t.checkins().map((e) => e.payload)).toEqual([
      { kind: "wake", at: at(3).toISOString(), minutesLate: 3 },
    ]);
    expect(t.replies).toEqual([
      { key: "routine.wake_recorded_late", params: { time: "06:03", minutes: 3 } },
    ]);
  });

  it("does not take a check-in before the wake time", async () => {
    const t = await setup(level("commit", "button"));
    const res = await t.app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: H,
      payload: { routineId: "wake" },
    });
    expect(res.json()).toMatchObject({ data: { recorded: true } });
    const early = await setup(level("commit", "button"));
    await early.press(-30);
    await early.job(0);
    await early.job(16);
    expect(early.faults()).toHaveLength(1);
  });

  it("answers a button of an earlier day without recording anything", async () => {
    const t = await setup(level("commit", "button"));
    await t.job(0);
    await t.press(24 * 60 + 30);
    expect(t.checkins()).toHaveLength(0);
    expect(t.replies.map((r) => r.key)).toEqual(["routine.wake_button_expired"]);
  });

  it("excuses a message we sent late", async () => {
    const t = await setup(level("commit", "button"));
    await t.job(9);
    await t.job(16);
    expect(t.sent).toHaveLength(1);
    expect(t.faults()).toHaveLength(0);
  });

  it("keeps the deadline that was in force when the button was sent", async () => {
    const t = await setup(level("commit", "button"));
    await t.job(0);
    t.set({ ...level("commit", "button"), "routine.wake.time": "09:00" });
    await t.job(16);
    expect(t.faults()).toHaveLength(1);
  });

  it("cannot be avoided by switching the method after the button was sent", async () => {
    const t = await setup(level("commit", "button"));
    await t.job(0);
    t.set(level("commit", "photo_challenge"));
    await t.job(5);
    await t.job(16);
    expect(t.sent.map((s) => s.kind)).toEqual(["button"]);
    expect(t.faults()).toHaveLength(1);
  });

  it("opens no fault for a routine raised to commit after the deadline", async () => {
    const t = await setup(level("track"));
    await t.job(0);
    await t.job(16);
    t.set(level("commit", "button"));
    await t.job(17);
    await t.job(24 * 60 - 1);
    expect(t.faults()).toHaveLength(0);
  });
});

describe("web_activity for wake-up", () => {
  it("is refused on the routine, and accepted for sleep", async () => {
    const t = await setup(level("remind"));
    const put = (id: string) =>
      t.app.inject({
        method: "PUT",
        url: `/routines/${id}`,
        headers: H,
        payload: { commit: { method: "web_activity" } },
      });
    const wake = await put("wake");
    expect(wake.statusCode).toBe(400);
    expect(wake.json().error.code).toBe("schedule.method_not_allowed");
    expect((await put("sleep")).statusCode).toBe(200);
  });
});

describe("a button morning on the routine card", () => {
  const rows: [string, number | null, string][] = [
    ["on time", 5, "kept"],
    ["late", 30, "late"],
    ["missed", null, "late"],
  ];
  it.each(rows)("marks %s", async (_name, pressAt, mark) => {
    const t = await setup(level("track"));
    await t.app.inject({ method: "GET", url: "/routines", headers: H });
    await t.job(0);
    if (pressAt !== null) await t.press(pressAt);
    await t.job(40);
    const res = await t.app.inject({ method: "GET", url: "/routines", headers: H });
    const wake = res.json().data.routines.find((r: { id: string }) => r.id === "wake");
    expect(wake.week.find((w: { date: string }) => w.date === DAY).mark).toBe(mark);
  });
});
