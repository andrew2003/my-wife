import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, SessionSummaryResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import en from "../src/locales/en.json";
import vi from "../src/locales/vi.json";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-18T03:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const TAB_AWAY = SETTINGS["monitor.tab_away_seconds"].default;

async function setup(readSessionFaults?: (u: string, s: string) => Promise<{ points: number }[]>) {
  let nowMs = T0;
  const published: { type: string; payload: Record<string, unknown> }[] = [];
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e) => void published.push(e as never),
    readSessionFaults,
  });
  const call = (method: "GET" | "POST", url: string, payload?: object, user = "u1") =>
    app.inject({ method, url, headers: { "x-user-id": user }, payload });
  const sessionId = (
    await call("POST", "/sessions/start", { taskId: "t1", profile: "camera", deviceId: "d" })
  ).json().data.sessionId as string;
  const setNow = (sec: number) => void (nowMs = T0 + sec * 1000);
  return { app, call, sessionId, setNow, published };
}

describe("GET /sessions/:id/summary", () => {
  it("counts hard-signal tickets, sums the session fault points and logs each event", async () => {
    const s = await setup(async () => [{ points: 2 }, { points: 3 }]);
    s.setNow(100);
    await s.call("POST", "/heartbeat", {
      sessionId: s.sessionId,
      sentAt: iso(100),
      events: [
        { type: "tab_away", startedAt: iso(0), endedAt: iso(TAB_AWAY + 5), confidence: 0.9 },
        { type: "yawn", startedAt: iso(90), confidence: 0.9 },
      ],
    });
    s.setNow(200);
    await s.call("POST", `/sessions/${s.sessionId}/end`);

    const res = await s.call("GET", `/sessions/${s.sessionId}/summary`);
    expect(res.statusCode).toBe(200);
    const body = SessionSummaryResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.distractionCount).toBe(1);
    expect(body.data.faultPoints).toBe(5);
    const kinds = body.data.log.map((l) => l.kind);
    expect(kinds).toEqual(["session_started", "distraction", "nudge", "session_ended"]);
    const times = body.data.log.map((l) => Date.parse(l.at));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    const distraction = body.data.log.find((l) => l.kind === "distraction")!;
    expect(distraction.messageKey).toBe("monitor.log.distraction.tab_away");
    expect(distraction.params).toMatchObject({ signal: "tab_away" });
  });

  it("uses only locale keys that exist in both locales", async () => {
    const s = await setup(async () => []);
    await s.call("POST", "/breaks/start", { sessionId: s.sessionId });
    s.setNow(60);
    await s.call("POST", "/breaks/end", { sessionId: s.sessionId });
    const res = await s.call("GET", `/sessions/${s.sessionId}/summary`);
    const body = SessionSummaryResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.log.map((l) => l.kind)).toEqual([
      "session_started",
      "break_started",
      "break_ended",
    ]);
    for (const l of body.data.log) {
      expect(en).toHaveProperty([l.messageKey]);
      expect(vi).toHaveProperty([l.messageKey]);
    }
  });

  it("is 404 for another user's or an unknown session, and 401 without a user", async () => {
    const s = await setup(async () => []);
    expect(
      (await s.call("GET", `/sessions/${s.sessionId}/summary`, undefined, "u2")).statusCode,
    ).toBe(404);
    expect((await s.call("GET", "/sessions/nope/summary")).statusCode).toBe(404);
    const anon = await s.app.inject({ method: "GET", url: `/sessions/${s.sessionId}/summary` });
    expect(anon.statusCode).toBe(401);
  });

  it("is 503 while the points cannot be read, never a guess", async () => {
    const s = await setup(async () => {
      throw new Error("rules down");
    });
    const res = await s.call("GET", `/sessions/${s.sessionId}/summary`);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("monitor.summary_unavailable");
  });
});

describe("fault.detected carries the session", () => {
  it("names the session of a hard-signal fault", async () => {
    const s = await setup();
    s.setNow(100);
    await s.call("POST", "/heartbeat", {
      sessionId: s.sessionId,
      sentAt: iso(100),
      events: [
        { type: "tab_away", startedAt: iso(0), endedAt: iso(TAB_AWAY + 5), confidence: 0.9 },
      ],
    });
    const fault = s.published.find((e) => e.type === "fault.detected")!;
    expect(fault.payload.sessionId).toBe(s.sessionId);
  });
});
