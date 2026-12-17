import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  OpenReasonTicketResponseSchema,
  SETTINGS,
  parseEvent,
  type EventEnvelope,
  type OutboundMessage,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import en from "../src/locales/en.json";
import vi from "../src/locales/vi.json";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-18T03:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const at = (sec: number) => new Date(T0 + sec * 1000);
const NO_FACE = SETTINGS["monitor.no_face_seconds"].default;
const TAB_AWAY = SETTINGS["monitor.tab_away_seconds"].default;
const HARD = ["no_face", "tab_away", "camera_off"] as const;

async function setup(settings: Record<string, unknown> = {}, profile = "camera") {
  let nowMs = T0;
  const events: EventEnvelope[] = [];
  const sent: OutboundMessage[] = [];
  let busDown = false;
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => {
      if (busDown && e.type === "fault.detected") throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => settings,
    sendUrgent: async (m) => void sent.push(m),
  });
  const post = (url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload: payload as object });
  const sessionId = (
    await post("/sessions/start", { taskId: "t1", profile, deviceId: "dev-a" })
  ).json().data.sessionId as string;
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  /** A heartbeat at `sec`; `skew` is how far the browser clock is ahead of the server. */
  const beat = async (sec: number, items: unknown[], skew = 0) => {
    setNow(sec);
    const res = await post("/heartbeat", { sessionId, sentAt: iso(sec + skew), events: items });
    expect(res.statusCode).toBe(200);
    return res;
  };
  return {
    app,
    events,
    sent,
    sessionId,
    post,
    beat,
    setNow,
    setBusDown: (down: boolean) => void (busDown = down),
    tickets: () => app.monitorState.tickets.all(),
    faults: () => events.filter((e) => e.type === "fault.detected"),
  };
}

const ev = (type: string, startSec: number, endSec?: number, confidence = 0.9) => ({
  type,
  startedAt: iso(startSec),
  ...(endSec === undefined ? {} : { endedAt: iso(endSec) }),
  confidence,
});

describe("client-reported hard signals", () => {
  it.each(HARD)("%s opens one ticket, one urgent message and fault.detected", async (signal) => {
    const s = await setup();
    await s.beat(100, [ev(signal, 40)]);

    expect(s.tickets()).toMatchObject([
      { signal, state: "open", sessionId: s.sessionId, occurredAt: iso(40), createdAt: iso(100) },
    ]);
    expect(s.app.monitorState.urgent.all()).toHaveLength(1);
    expect(s.faults()).toHaveLength(1);
    expect(parseEvent(s.faults()[0]).success).toBe(true);
    expect(s.faults()[0]?.payload).toMatchObject({
      type: signal,
      signalRef: s.tickets()[0]?.signalRef,
      occurredAt: iso(40),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
    });
    await s.app.runUrgentJob(at(100));
    await s.app.runUrgentJob(at(101));
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.message.key).toBe(`monitor.urgent.${signal}`);
  });

  it.each(HARD)("%s has urgent texts in both locales", (signal) => {
    expect(en).toHaveProperty([`monitor.urgent.${signal}`]);
    expect(vi).toHaveProperty([`monitor.urgent.${signal}`]);
  });

  it("opens no second ticket for a repeated event", async () => {
    const s = await setup();
    await s.beat(100, [ev("no_face", 40), ev("no_face", 40)]);
    await s.beat(110, [ev("no_face", 40)]);
    await s.beat(120, [ev("no_face", 40, 115)]);
    expect(s.tickets()).toHaveLength(1);
    expect(s.app.monitorState.urgent.all()).toHaveLength(1);
    expect(s.faults()).toHaveLength(1);
  });

  it("opens one ticket when the same event arrives twice at once", async () => {
    const s = await setup();
    await Promise.all([s.beat(100, [ev("no_face", 40)]), s.beat(100, [ev("no_face", 40)])]);
    expect(s.tickets()).toHaveLength(1);
    expect(s.app.monitorState.urgent.all()).toHaveLength(1);
  });

  it("opens a new ticket for a new occurrence", async () => {
    const s = await setup();
    await s.beat(100, [ev("no_face", 40)]);
    await s.beat(200, [ev("no_face", 150)]);
    expect(s.tickets()).toHaveLength(2);
  });

  it("opens no ticket during a manual break", async () => {
    const s = await setup();
    s.setNow(10);
    await s.post("/breaks/start", { sessionId: s.sessionId });
    await s.beat(
      200,
      HARD.map((t) => ev(t, 20)),
    );
    await s.beat(300, [ev("tab_away", 30, 290)]);
    expect(s.tickets()).toEqual([]);
    expect(s.faults()).toEqual([]);
    expect(s.app.monitorState.urgent.all()).toEqual([]);
  });

  it("opens no ticket during a scheduled pause", async () => {
    const s = await setup();
    s.setNow(10);
    await s.app.startScheduledBreak("u1", s.sessionId, 5);
    await s.beat(100, [ev("no_face", 20)]);
    expect(s.tickets()).toEqual([]);
  });

  it("opens no ticket for a signal of a break that is reported after it ended", async () => {
    const s = await setup();
    s.setNow(10);
    await s.post("/breaks/start", { sessionId: s.sessionId });
    s.setNow(200);
    await s.post("/breaks/end", { sessionId: s.sessionId });
    await s.beat(205, [ev("tab_away", 20, 201)]);
    expect(s.tickets()).toEqual([]);
  });

  it("corrects a skewed browser clock before comparing with a break", async () => {
    const s = await setup();
    s.setNow(10);
    await s.post("/breaks/start", { sessionId: s.sessionId });
    s.setNow(200);
    await s.post("/breaks/end", { sessionId: s.sessionId });
    await s.beat(205, [ev("tab_away", 1020, 1199)], 1000);
    expect(s.tickets()).toEqual([]);
  });

  it("still counts a signal that happened before the pause was pressed", async () => {
    const s = await setup();
    s.setNow(100);
    await s.post("/breaks/start", { sessionId: s.sessionId });
    await s.beat(105, [ev("tab_away", 10, 90)]);
    expect(s.tickets()).toHaveLength(1);
  });

  it("counts the part of an absence after the allowed end of a break", async () => {
    const s = await setup();
    s.setNow(10);
    await s.app.startScheduledBreak("u1", s.sessionId, 1);
    await s.beat(70 + TAB_AWAY, [ev("tab_away", 20, 70 + TAB_AWAY)]);
    expect(s.tickets()).toMatchObject([{ occurredAt: iso(70) }]);
  });

  it.each([
    ["no_face", NO_FACE],
    ["tab_away", TAB_AWAY],
  ])("ignores a finished %s shorter than its setting", async (signal, seconds) => {
    const s = await setup();
    await s.beat(200, [ev(signal, 100, 100 + seconds - 1)]);
    expect(s.tickets()).toEqual([]);
    await s.beat(210, [ev(signal, 110, 110 + seconds)]);
    expect(s.tickets()).toHaveLength(1);
  });

  it.each([
    ["no_face", NO_FACE],
    ["tab_away", TAB_AWAY],
  ])("waits for the duration of an ongoing %s", async (signal, seconds) => {
    const s = await setup();
    await s.beat(101, [ev(signal, 100)]);
    await s.beat(100 + seconds - 1, [ev(signal, 100)]);
    expect(s.tickets()).toEqual([]);
    expect(s.faults()).toEqual([]);
    await s.beat(100 + seconds, [ev(signal, 100)]);
    expect(s.tickets()).toMatchObject([{ signal, occurredAt: iso(100) }]);
    expect(s.faults()).toHaveLength(1);
  });

  it("follows the user's own duration setting", async () => {
    const s = await setup({ "monitor.tab_away_seconds": 5 });
    await s.beat(100, [ev("tab_away", 50, 55)]);
    expect(s.tickets()).toHaveLength(1);
  });

  it("never turns an ambiguous result into a fault", async () => {
    const s = await setup({ "monitor.ambiguous_confidence_below": 0.8 });
    await s.beat(100, [ev("no_face", 40, undefined, 0.79)]);
    expect(s.tickets()).toEqual([]);
  });

  it("ignores server-side signals claimed by the client", async () => {
    const s = await setup();
    await s.beat(100, [ev("heartbeat_lost", 40)]);
    expect(s.tickets()).toEqual([]);
  });

  it("ignores camera signals in a checklist session but keeps tab_away", async () => {
    const s = await setup({}, "checklist_only");
    await s.beat(100, [ev("no_face", 10), ev("camera_off", 10), ev("tab_away", 10)]);
    expect(s.tickets().map((t) => t.signal)).toEqual(["tab_away"]);
  });

  it("opens nothing for a session without monitoring", async () => {
    const s = await setup({}, "none");
    await s.beat(
      100,
      HARD.map((t) => ev(t, 10)),
    );
    expect(s.tickets()).toEqual([]);
  });

  it("keeps the heartbeat and the nudges when fault.detected cannot be published", async () => {
    const s = await setup();
    s.setBusDown(true);
    const res = await s.beat(100, [ev("no_face", 40), ev("yawn", 90)]);
    expect(res.json().data.nudges).toHaveLength(1);
    expect(s.tickets()).toEqual([]);
    s.setBusDown(false);
    await s.beat(110, [ev("no_face", 40)]);
    expect(s.tickets()).toHaveLength(1);
  });

  it.each(HARD)("GET /tickets/open names the %s signal", async (signal) => {
    const s = await setup();
    await s.beat(100, [ev(signal, 30)]);
    const res = await s.app.inject({
      method: "GET",
      url: "/tickets/open",
      headers: { "x-user-id": "u1" },
    });
    expect(OpenReasonTicketResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(res.json().data.ticket).toMatchObject({ id: s.tickets()[0]?.id, signal });
  });
});
