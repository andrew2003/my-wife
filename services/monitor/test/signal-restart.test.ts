import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createDurableSignalStore, type MonitoredBlock } from "../src/index";
import type { OpenSignal, SignalBackend } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-22T03:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const at = (sec: number) => new Date(T0 + sec * 1000);
const NO_FACE = SETTINGS["monitor.no_face_seconds"].default;
const MISSING = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const GRACE_SEC = SETTINGS["monitor.late_start_grace_minutes"].default * 60;

/** The database: the only thing that outlives a `monitor` process. */
function database() {
  const rows = new Map<string, OpenSignal>();
  let down = false;
  const check = () => {
    if (down) throw new Error("database down");
  };
  const backend: SignalBackend = {
    load: async () => {
      check();
      return [...rows.values()].map((r) => ({ ...r }));
    },
    save: async (s) => {
      check();
      rows.set(s.signalRef, { ...s });
    },
    delete: async (ref) => {
      check();
      rows.delete(ref);
    },
  };
  return { rows, backend, setDown: (value: boolean) => void (down = value) };
}

/** One `monitor` process: fresh memory over the same database. */
async function start(db: ReturnType<typeof database>, blocks: MonitoredBlock[] = []) {
  let nowMs = T0;
  let busDown = false;
  const events: EventEnvelope[] = [];
  const signals = createDurableSignalStore(db.backend, () => undefined);
  await signals.flush();
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => {
      if (busDown && e.type === "fault.signal_ended") throw new Error("bus down");
      events.push(e);
    },
    readSettings: async () => ({}),
    sendUrgent: async () => {},
    listMonitoredBlocks: async () => blocks,
    state: { signals },
  });
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  const post = (url: string, payload: unknown, userId = "u1") =>
    app.inject({
      method: "POST",
      url,
      headers: { "x-user-id": userId },
      payload: payload as object,
    });
  const startSession = async (sec: number) => {
    setNow(sec);
    const res = await post("/sessions/start", {
      taskId: "t1",
      profile: "camera",
      deviceId: "dev-a",
    });
    return res.json().data.sessionId as string;
  };
  const beat = async (sessionId: string, sec: number, items: unknown[] = [], userId = "u1") => {
    setNow(sec);
    return post("/heartbeat", { sessionId, sentAt: iso(sec), events: items }, userId);
  };
  return {
    app,
    signals,
    events,
    setNow,
    post,
    startSession,
    beat,
    ends: () =>
      events
        .filter((e) => e.type === "fault.signal_ended")
        .map((e) => e.payload as { signalRef: string; endedAt: string }),
    setBusDown: (value: boolean) => void (busDown = value),
  };
}

const ev = (type: string, startSec: number, endSec?: number) => ({
  type,
  startedAt: iso(startSec),
  ...(endSec === undefined ? {} : { endedAt: iso(endSec) }),
  confidence: 0.9,
});

const sessionEnded = (sessionId: string, endSec: number) =>
  ({
    id: `session-ended-${sessionId}`,
    type: "session.ended",
    userId: "u1",
    occurredAt: iso(endSec),
    schemaVersion: 1,
    payload: { sessionId, endedAt: iso(endSec) },
  }) as unknown as EventEnvelope;

/** A process with an ongoing `no_face` signal, then stopped. */
async function withOpenNoFace(db: ReturnType<typeof database>) {
  const first = await start(db);
  const sessionId = await first.startSession(0);
  await first.beat(sessionId, 100 + NO_FACE, [ev("no_face", 100)]);
  await first.app.close();
  return { sessionId, signalRef: `no_face-${sessionId}-${iso(100)}` };
}

/** A process that opened a `heartbeat_lost` signal (last sign of life at 10 s), then stopped. */
async function withLostHeartbeat(db: ReturnType<typeof database>) {
  const first = await start(db);
  const sessionId = await first.startSession(0);
  await first.beat(sessionId, 10);
  await first.app.runGapCheck(at(10 + MISSING));
  await first.app.close();
  return { sessionId, signalRef: `heartbeat_lost-${sessionId}-${iso(10)}` };
}

const block: MonitoredBlock = {
  blockId: "b1",
  userId: "u1",
  startsAt: iso(0),
  endsAt: iso(3600),
  dayOff: false,
  leaveGranted: false,
};

async function withOpenLateStart(db: ReturnType<typeof database>) {
  const first = await start(db, [block]);
  await first.app.runLateStartCheck(at(GRACE_SEC));
  await first.app.close();
}

describe("the end of a fault signal across a restart", () => {
  it("ends a lost heartbeat at the first heartbeat after the restart, once", async () => {
    const db = database();
    const { sessionId, signalRef } = await withLostHeartbeat(db);
    const next = await start(db);
    await next.app.runGapCheck(at(650));
    expect(next.ends()).toEqual([]);
    const res = await next.beat(sessionId, 700);
    // The session itself is gone with the old process.
    expect(res.statusCode).toBe(404);
    await next.beat(sessionId, 710);
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(700) }]);
    await next.app.close();
    const third = await start(db);
    await third.beat(sessionId, 800);
    await third.app.runGapCheck(at(800));
    expect(third.ends()).toEqual([]);
  });

  it("ends a browser signal at the end the browser reports after the restart", async () => {
    const db = database();
    const { sessionId, signalRef } = await withOpenNoFace(db);
    const next = await start(db);
    await next.beat(sessionId, 700, [ev("no_face", 100)]);
    expect(next.ends()).toEqual([]);
    await next.beat(sessionId, 900, [ev("no_face", 100, 890)]);
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(890) }]);
  });

  it("does not take another user's report for the signal", async () => {
    const db = database();
    const { sessionId } = await withOpenNoFace(db);
    const next = await start(db);
    await next.beat(sessionId, 900, [ev("no_face", 100, 890)], "u2");
    await next.post(`/sessions/${sessionId}/end`, {}, "u2");
    expect(next.ends()).toEqual([]);
  });

  it("takes the end of the focus session from schedule", async () => {
    const db = database();
    const { sessionId, signalRef } = await withOpenNoFace(db);
    const next = await start(db);
    next.setNow(2000);
    await next.app.onScheduleSession(sessionEnded(sessionId, 800));
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(800) }]);
  });

  it("closes a signal when the user ends the lost session", async () => {
    const db = database();
    const { sessionId, signalRef } = await withOpenNoFace(db);
    const next = await start(db);
    next.setNow(800);
    const res = await next.post(`/sessions/${sessionId}/end`, {});
    expect(res.statusCode).toBe(404);
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(800) }]);
  });

  it.each([
    ["no_face", withOpenNoFace],
    ["heartbeat_lost", withLostHeartbeat],
  ])("closes a %s signal when the user starts a new session", async (_name, open) => {
    const db = database();
    const { signalRef } = await open(db);
    const next = await start(db);
    await next.startSession(1500);
    await next.app.runGapCheck(at(1500));
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(1500) }]);
  });

  it("ends a late start at the block end", async () => {
    const db = database();
    await withOpenLateStart(db);
    const next = await start(db);
    await next.app.runGapCheck(at(3599));
    expect(next.ends()).toEqual([]);
    await next.app.runGapCheck(at(3700));
    expect(next.ends()).toEqual([{ signalRef: "late_start-b1", endedAt: iso(3600) }]);
  });

  it("ends a late start at the camera start", async () => {
    const db = database();
    await withOpenLateStart(db);
    const next = await start(db);
    const sessionId = await next.startSession(2000);
    await next.beat(sessionId, 2010);
    expect(next.ends()).toEqual([{ signalRef: "late_start-b1", endedAt: iso(2010) }]);
  });

  it("sends an end that was known but not accepted by the bus before the restart", async () => {
    const db = database();
    const first = await start(db);
    const sessionId = await first.startSession(0);
    await first.beat(sessionId, 100 + NO_FACE, [ev("no_face", 100)]);
    first.setBusDown(true);
    await first.beat(sessionId, 900, [ev("no_face", 100, 890)]);
    await first.app.close();
    const next = await start(db);
    await next.app.runGapCheck(at(1000));
    expect(next.ends()).toMatchObject([{ endedAt: iso(890) }]);
  });

  it("keeps nothing for a signal that was over when it was detected", async () => {
    const db = database();
    const first = await start(db);
    const sessionId = await first.startSession(0);
    await first.beat(sessionId, 1000, [ev("no_face", 100, 100 + NO_FACE + 50)]);
    await first.app.close();
    expect(db.rows.size).toBe(0);
  });

  it("still opens the fault while the database is down, and stores it later", async () => {
    const db = database();
    db.setDown(true);
    const first = await start(db);
    const sessionId = await first.startSession(0);
    await first.beat(sessionId, 100 + NO_FACE, [ev("no_face", 100)]);
    expect(first.events.map((e) => e.type)).toContain("fault.detected");
    expect(db.rows.size).toBe(0);
    db.setDown(false);
    await first.app.runGapCheck(at(100 + NO_FACE + 5));
    await first.app.close();
    expect(db.rows.size).toBe(1);
  });
});

describe("while the stored signals are not loaded yet (database down at the start)", () => {
  /** A `monitor` that starts while the database is down; `recover` brings it back and loads. */
  async function startWithoutDatabase(db: ReturnType<typeof database>, blocks?: MonitoredBlock[]) {
    db.setDown(true);
    const next = await start(db, blocks);
    const recover = async (sec: number) => {
      db.setDown(false);
      await next.signals.flush();
      next.setNow(sec);
      await next.app.runGapCheck(at(sec));
    };
    return { ...next, recover };
  }

  it("still takes heartbeats", async () => {
    const next = await startWithoutDatabase(database());
    const sessionId = await next.startSession(0);
    expect((await next.beat(sessionId, 10)).statusCode).toBe(200);
  });

  it("keeps the end the browser reported for a lost session", async () => {
    const db = database();
    const { sessionId, signalRef } = await withOpenNoFace(db);
    const next = await startWithoutDatabase(db);
    await next.beat(sessionId, 900, [ev("no_face", 100, 890)]);
    expect(next.ends()).toEqual([]);
    await next.recover(1000);
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(890) }]);
  });

  it("keeps the first heartbeat of a lost session", async () => {
    const db = database();
    const { sessionId, signalRef } = await withLostHeartbeat(db);
    const next = await startWithoutDatabase(db);
    await next.beat(sessionId, 700);
    await next.beat(sessionId, 710);
    await next.recover(1000);
    expect(next.ends()).toEqual([{ signalRef, endedAt: iso(700) }]);
  });

  it("keeps the end of a focus session and the end request", async () => {
    for (const end of ["event", "request"]) {
      const db = database();
      const { sessionId, signalRef } = await withOpenNoFace(db);
      const next = await startWithoutDatabase(db);
      next.setNow(800);
      if (end === "event") await next.app.onScheduleSession(sessionEnded(sessionId, 800));
      else await next.post(`/sessions/${sessionId}/end`, {});
      await next.recover(1000);
      expect(next.ends()).toEqual([{ signalRef, endedAt: iso(800) }]);
    }
  });

  it("does not replace a stored end with a signal opened again", async () => {
    const db = database();
    const first = await start(db, [block]);
    await first.app.runLateStartCheck(at(GRACE_SEC));
    first.setBusDown(true);
    await first.beat(await first.startSession(400), 410);
    await first.app.runGapCheck(at(415));
    await first.app.close();
    const next = await startWithoutDatabase(db, [block]);
    await next.app.runLateStartCheck(at(1000));
    await next.app.runGapCheck(at(3700));
    // Nothing is announced or written before the stored signals are known.
    expect(next.ends()).toEqual([]);
    expect([...db.rows.values()]).toMatchObject([{ endedAt: iso(410) }]);
    await next.recover(3800);
    expect(next.ends()).toEqual([{ signalRef: "late_start-b1", endedAt: iso(410) }]);
    await next.app.close();
    expect(db.rows.size).toBe(0);
  });

  it("stores a signal opened meanwhile once the database is back", async () => {
    const db = database();
    const next = await startWithoutDatabase(db);
    const sessionId = await next.startSession(0);
    await next.beat(sessionId, 100 + NO_FACE, [ev("no_face", 100)]);
    expect(db.rows.size).toBe(0);
    await next.recover(100 + NO_FACE + 5);
    await next.app.close();
    expect(db.rows.size).toBe(1);
  });
});
