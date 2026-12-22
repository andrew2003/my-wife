import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp, type MonitoredBlock } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-18T03:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const at = (sec: number) => new Date(T0 + sec * 1000);
const NO_FACE = SETTINGS["monitor.no_face_seconds"].default;
const MISSING = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const GRACE_SEC = SETTINGS["monitor.late_start_grace_minutes"].default * 60;

async function setup(blocks: MonitoredBlock[] = []) {
  let nowMs = T0;
  const events: EventEnvelope[] = [];
  let endBusDown = false;
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => {
      if (endBusDown && e.type === "fault.signal_ended") throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => ({}),
    sendUrgent: async () => {},
    listMonitoredBlocks: async (now) => blocks.filter((b) => Date.parse(b.endsAt) > +now),
  });
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  const post = (url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload: payload as object });
  const start = async (sec = 0) => {
    setNow(sec);
    const res = await post("/sessions/start", {
      taskId: "t1",
      profile: "camera",
      deviceId: "dev-a",
    });
    return res.json().data.sessionId as string;
  };
  const beat = async (sessionId: string, sec: number, items: unknown[] = []) => {
    setNow(sec);
    const res = await post("/heartbeat", { sessionId, sentAt: iso(sec), events: items });
    expect(res.statusCode).toBe(200);
  };
  const of = (type: string) => events.filter((e) => e.type === type);
  return {
    app,
    events,
    setNow,
    post,
    start,
    beat,
    detected: () => of("fault.detected").map((e) => e.payload as Record<string, unknown>),
    ends: () => of("fault.signal_ended").map((e) => e.payload as Record<string, unknown>),
    setEndBusDown: (down: boolean) => void (endBusDown = down),
  };
}

const ev = (type: string, startSec: number, endSec?: number) => ({
  type,
  startedAt: iso(startSec),
  ...(endSec === undefined ? {} : { endedAt: iso(endSec) }),
  confidence: 0.9,
});

describe("the end of a fault signal", () => {
  it("is sent with fault.detected when the episode is already over", async () => {
    const s = await setup();
    const id = await s.start();
    await s.beat(id, 1000, [ev("no_face", 100, 100 + NO_FACE + 50)]);
    expect(s.detected()).toMatchObject([{ signalEndedAt: iso(100 + NO_FACE + 50) }]);
    await s.beat(id, 1010);
    expect(s.ends()).toHaveLength(0);
  });

  it("follows once when an ongoing episode ends", async () => {
    const s = await setup();
    const id = await s.start();
    await s.beat(id, 100 + NO_FACE, [ev("no_face", 100)]);
    expect(s.detected()).toMatchObject([{ signalEndedAt: null }]);
    const signalRef = s.detected()[0]!.signalRef;
    await s.beat(id, 700, [ev("no_face", 100)]);
    expect(s.ends()).toHaveLength(0);
    await s.beat(id, 900, [ev("no_face", 100, 890)]);
    await s.beat(id, 910, [ev("no_face", 100, 890)]);
    expect(s.ends()).toEqual([{ signalRef, endedAt: iso(890) }]);
    const sent = s.events.find((e) => e.type === "fault.signal_ended")!;
    expect(parseEvent(sent).success).toBe(true);
  });

  it("is the session end for an episode the browser never closed", async () => {
    const s = await setup();
    const id = await s.start();
    await s.beat(id, 100 + NO_FACE, [ev("no_face", 100)]);
    s.setNow(800);
    await s.post(`/sessions/${id}/end`, {});
    expect(s.ends()).toMatchObject([{ endedAt: iso(800) }]);
  });

  it("is the first heartbeat after a lost heartbeat", async () => {
    const s = await setup();
    const id = await s.start();
    await s.beat(id, 10);
    await s.app.runGapCheck(at(10 + MISSING));
    expect(s.detected()).toMatchObject([{ occurredAt: iso(10), signalEndedAt: null }]);
    expect(s.ends()).toHaveLength(0);
    await s.beat(id, 700);
    await s.beat(id, 710);
    expect(s.ends()).toMatchObject([{ endedAt: iso(700) }]);
  });

  const block: MonitoredBlock = {
    blockId: "b1",
    userId: "u1",
    startsAt: iso(0),
    endsAt: iso(3600),
    dayOff: false,
    leaveGranted: false,
  };

  it("is the camera start for a late start", async () => {
    const s = await setup([block]);
    s.setNow(GRACE_SEC);
    await s.app.runLateStartCheck(at(GRACE_SEC));
    expect(s.detected()).toMatchObject([{ type: "late_start", signalEndedAt: null }]);
    const id = await s.start(2000);
    await s.app.runGapCheck(at(2000));
    // A session without a camera signal does not end a late start.
    expect(s.ends()).toHaveLength(0);
    await s.beat(id, 2010);
    expect(s.ends()).toMatchObject([{ endedAt: iso(2010) }]);
  });

  it("is the block end for a late start with no session", async () => {
    const s = await setup([block]);
    s.setNow(GRACE_SEC);
    await s.app.runLateStartCheck(at(GRACE_SEC));
    await s.app.runGapCheck(at(3599));
    expect(s.ends()).toHaveLength(0);
    await s.app.runGapCheck(at(3700));
    expect(s.ends()).toMatchObject([{ endedAt: iso(3600) }]);
  });

  it("is retried by the next gap check when the bus refuses it", async () => {
    const s = await setup();
    const id = await s.start();
    await s.beat(id, 100 + NO_FACE, [ev("no_face", 100)]);
    s.setEndBusDown(true);
    s.setNow(800);
    const res = await s.post(`/sessions/${id}/end`, {});
    expect(res.statusCode).toBe(200);
    s.setEndBusDown(false);
    await s.app.runGapCheck(at(900));
    expect(s.ends()).toMatchObject([{ endedAt: iso(800) }]);
  });
});
