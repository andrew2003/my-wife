import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-11-26T03:00:00.000Z");
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const BREAK_MIN = SETTINGS["monitor.break_max_minutes"].default;
const PER_DAY = SETTINGS["monitor.breaks_per_day"].default;
const SID = "s1";
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();

async function setup() {
  let nowMs = T0;
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
  });
  let n = 0;
  const follow = (type: string, payload: Record<string, unknown>) =>
    app.onScheduleSession({
      id: `e${++n}`,
      type,
      occurredAt: new Date(nowMs).toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { taskId: "t1", ...payload },
    } as EventEnvelope);
  const started = (sessionId = SID, monitoringProfile: string | undefined = "camera") =>
    follow("session.started", {
      sessionId,
      startedAt: new Date(nowMs).toISOString(),
      ...(monitoringProfile ? { monitoringProfile } : {}),
    });
  const paused = (atSec: number) =>
    follow("session.paused", {
      sessionId: SID,
      pausedAt: iso(atSec),
      resumeBy: iso(atSec + BREAK_MIN * 60),
    });
  const resumed = (atSec: number) =>
    follow("session.resumed", { sessionId: SID, resumedAt: iso(atSec) });
  const ended = (atSec: number) => follow("session.ended", { sessionId: SID, endedAt: iso(atSec) });
  const post = (url: string, payload?: unknown) =>
    app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload: payload as object });
  const beat = (focus: object[] = [], sessionId = SID) =>
    post("/heartbeat", { sessionId, sentAt: new Date(nowMs).toISOString(), events: focus });
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  const gap = async (sec: number) => (await app.runGapCheck(new Date(T0 + sec * 1000))).tickets;
  const signals = () =>
    events.filter((e) => e.type === "fault.detected" || e.type === "focus.signal_detected");
  return { app, events, follow, started, paused, resumed, ended, post, beat, setNow, gap, signals };
}

const tabAway = (fromSec: number) => ({ type: "tab_away", startedAt: iso(fromSec), confidence: 1 });
const yawn = (fromSec: number) => ({ type: "yawn", startedAt: iso(fromSec), confidence: 1 });

describe("monitoring session of a focus session", () => {
  it("answers heartbeats, breaks and the end under the schedule session id", async () => {
    const s = await setup();
    await s.started();
    const announced = s.events.find((e) => e.type === "monitor.session_started");
    expect(announced?.payload).toMatchObject({ sessionId: SID, taskId: "t1" });
    expect(parseEvent(announced).success).toBe(true);
    expect((await s.beat()).statusCode).toBe(200);
    expect((await s.post("/breaks/start", { sessionId: SID })).statusCode).toBe(200);
    expect((await s.post("/breaks/end", { sessionId: SID })).statusCode).toBe(200);
    expect((await s.post(`/sessions/${SID}/end`)).statusCode).toBe(200);
  });

  it("raises no heartbeat fault for a session whose device never reported", async () => {
    const s = await setup();
    await s.started();
    expect(await s.gap(GAP * 10)).toEqual([]);
  });

  it("raises a heartbeat fault once a reporting device falls silent", async () => {
    const s = await setup();
    await s.started();
    s.setNow(10);
    await s.beat();
    expect(await s.gap(10 + GAP)).toHaveLength(1);
  });

  it.each(["none", "offline_checkin", undefined])(
    "raises no hard signal for a task with profile %s",
    async (profile) => {
      const s = await setup();
      await s.started(SID, profile ?? "");
      s.setNow(10);
      await s.beat([tabAway(0)]);
      s.setNow(600);
      expect((await s.beat([tabAway(0)])).statusCode).toBe(200);
      expect(await s.gap(600 + GAP * 10)).toEqual([]);
      expect(s.signals()).toEqual([]);
    },
  );

  it("ignores a repeated start, also after the session ended", async () => {
    const s = await setup();
    await s.started();
    await s.started();
    await s.ended(60);
    await s.started();
    expect(s.events.filter((e) => e.type === "monitor.session_started")).toHaveLength(1);
    expect((await s.beat()).statusCode).toBe(409);
  });

  it("keeps one active session per user: the newer focus session replaces the older", async () => {
    const s = await setup();
    await s.started();
    await s.beat();
    await s.started("s2");
    expect((await s.beat()).statusCode).toBe(409);
    expect((await s.beat([], "s2")).statusCode).toBe(200);
  });

  it("ends the monitoring session when schedule ends the focus session", async () => {
    const s = await setup();
    await s.started();
    await s.beat();
    await s.ended(60);
    expect(s.events.map((e) => e.type)).toContain("monitor.session_ended");
    expect(await s.gap(60 + GAP * 10)).toEqual([]);
    expect((await s.post(`/sessions/${SID}/end`)).statusCode).toBe(200);
  });
});

describe("a pause of the focus session", () => {
  async function pausedSession() {
    const s = await setup();
    await s.started();
    s.setNow(10);
    await s.beat();
    await s.paused(10);
    return s;
  }

  it("raises no signal or fault for a hidden tab or a missing heartbeat before resumeBy", async () => {
    const s = await pausedSession();
    expect(await s.gap(10 + BREAK_MIN * 60 - 1)).toEqual([]);
    s.setNow(10 + BREAK_MIN * 60 - 1);
    await s.beat([tabAway(20), yawn(20)]);
    expect(s.signals()).toEqual([]);
  });

  it("counts absence from resumeBy when nobody resumes", async () => {
    const s = await pausedSession();
    const resumeBy = 10 + BREAK_MIN * 60;
    expect(await s.gap(resumeBy + GAP - 1)).toEqual([]);
    expect(await s.gap(resumeBy + GAP)).toHaveLength(1);
  });

  it("monitors again from the resume", async () => {
    const s = await pausedSession();
    s.setNow(100);
    await s.resumed(100);
    expect(s.events.map((e) => e.type)).toContain("break.ended");
    expect(await s.gap(100 + GAP - 1)).toEqual([]);
    expect(await s.gap(100 + GAP)).toHaveLength(1);
  });

  it("can only be ended by schedule, not by the monitor break route", async () => {
    const s = await pausedSession();
    expect((await s.post("/breaks/end", { sessionId: SID })).statusCode).toBe(409);
    expect(await s.gap(10 + BREAK_MIN * 60 - 1)).toEqual([]);
  });

  it("uses none of the monitor's own break quota", async () => {
    const s = await pausedSession();
    s.setNow(20);
    await s.resumed(20);
    for (let i = 0; i < PER_DAY; i++) {
      expect((await s.post("/breaks/start", { sessionId: SID })).statusCode).toBe(200);
      await s.post("/breaks/end", { sessionId: SID });
    }
  });

  it("ends a later pause on its resume when an earlier one had run out", async () => {
    const s = await pausedSession();
    const second = 10 + BREAK_MIN * 60 + 30;
    s.setNow(second);
    await s.paused(second);
    s.setNow(second + 20);
    await s.resumed(second + 20);
    expect(s.app.monitorState.breaks.all().filter((b) => b.endedAt === null)).toEqual([]);
    expect(await s.gap(second + 20 + GAP)).toHaveLength(1);
  });

  it("is not reopened by a pause delivered after its resume", async () => {
    const s = await setup();
    await s.started();
    s.setNow(10);
    await s.beat();
    s.setNow(100);
    await s.resumed(100);
    await s.paused(10);
    expect(await s.gap(100 + GAP)).toHaveLength(1);
  });

  it("is not ended by a late resume of an earlier pause", async () => {
    const s = await pausedSession();
    const second = 10 + BREAK_MIN * 60 + 30;
    s.setNow(second);
    await s.paused(second);
    await s.resumed(20);
    expect(await s.gap(second + BREAK_MIN * 60 - 1)).toEqual([]);
  });

  it("is over when the focus session is stopped", async () => {
    const s = await pausedSession();
    s.setNow(100);
    await s.ended(100);
    expect(s.events.map((e) => e.type)).toContain("break.ended");
    expect(s.app.monitorState.breaks.all().filter((b) => b.endedAt === null)).toEqual([]);
    expect(await s.gap(100 + BREAK_MIN * 60 + GAP * 10)).toEqual([]);
  });
});
