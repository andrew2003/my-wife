import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope, type OutboundMessage } from "@my-wife/contracts";
import { createApp, startMonitorJobs } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-11-26T03:00:00.000Z");
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const BREAK_MIN = SETTINGS["monitor.break_max_minutes"].default;
const CHAT = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const at = (sec: number) => new Date(T0 + sec * 1000);

afterEach(() => void vi.useRealTimers());

describe("monitoring jobs", () => {
  const runner = (run: () => Promise<{ failed: string[] }>) => {
    const calls: Record<"gap" | "late" | "urgent", Date[]> = { gap: [], late: [], urgent: [] };
    const job = (name: "gap" | "late" | "urgent") => (now: Date) => {
      calls[name].push(now);
      return run();
    };
    return {
      calls,
      jobs: {
        runGapCheck: job("gap"),
        runLateStartCheck: job("late"),
        runUrgentJob: job("urgent"),
      },
    };
  };
  const log = () => ({ warn: vi.fn(), error: vi.fn() });

  it("runs the gap, late-start and urgent jobs as time passes, until stopped", async () => {
    vi.useFakeTimers({ now: T0 });
    const r = runner(async () => ({ failed: [] }));
    const jobs = startMonitorJobs(r.jobs, { now: () => new Date(), tickMs: 1000, log: log() });
    await vi.advanceTimersByTimeAsync(3000);
    jobs.stop();
    await vi.advanceTimersByTimeAsync(3000);
    for (const times of Object.values(r.calls)) {
      expect(times).toEqual([at(1), at(2), at(3)]);
    }
  });

  it("does not start a job again while its last run is still going", async () => {
    vi.useFakeTimers({ now: T0 });
    const r = runner(() => new Promise(() => {}));
    const jobs = startMonitorJobs(r.jobs, { now: () => new Date(), tickMs: 1000, log: log() });
    await vi.advanceTimersByTimeAsync(5000);
    jobs.stop();
    expect(r.calls.urgent).toHaveLength(1);
  });

  it("logs a thrown job and runs it again, and reports the same failure only once", async () => {
    vi.useFakeTimers({ now: T0 });
    let n = 0;
    const r = runner(async () => {
      if (++n <= 3) throw new Error("boom");
      return { failed: ["t1"] };
    });
    const out = log();
    const jobs = startMonitorJobs(r.jobs, { now: () => new Date(), tickMs: 1000, log: out });
    await vi.advanceTimersByTimeAsync(6000);
    jobs.stop();
    expect(out.error).toHaveBeenCalledTimes(3);
    expect(out.warn).toHaveBeenCalledTimes(3);
  });
});

describe("the urgent job and a session in a pause", () => {
  async function ticketed() {
    let now = at(0);
    const sent: OutboundMessage[] = [];
    const events: EventEnvelope[] = [];
    const app = await createApp(config, {
      now: () => now,
      publish: (e) => void events.push(e),
      sendUrgent: async (m) => void sent.push(m),
    });
    const post = (url: string, payload: object) =>
      app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });
    const start = await post("/sessions/start", {
      taskId: null,
      profile: "camera",
      deviceId: "d",
    });
    const sessionId = start.json().data.sessionId as string;
    now = at(GAP);
    await app.runGapCheck(now);
    const setNow = (sec: number) => (now = at(sec));
    const urgentSent = () => events.filter((e) => e.type === "urgent.sent");
    return { app, post, sessionId, sent, urgentSent, setNow };
  }

  it("sends nothing during the pause, and sends once it is over", async () => {
    const s = await ticketed();
    await s.post("/breaks/start", { sessionId: s.sessionId });
    await s.app.runUrgentJob(s.setNow(GAP + 1));
    expect(s.sent).toEqual([]);
    expect(s.urgentSent()).toEqual([]);
    await s.app.runUrgentJob(s.setNow(GAP + BREAK_MIN * 60));
    expect(s.sent).toHaveLength(1);
  });

  it("does not send a stale message because of a pause that began too late", async () => {
    const s = await ticketed();
    const silent = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;
    s.setNow(GAP + silent);
    await s.post("/breaks/start", { sessionId: s.sessionId });
    await s.app.runUrgentJob(s.setNow(GAP + silent + BREAK_MIN * 60));
    expect(s.sent).toEqual([]);
  });

  it("does not escalate during the pause", async () => {
    const s = await ticketed();
    await s.app.runUrgentJob(s.setNow(GAP));
    expect(s.sent).toHaveLength(1);
    await s.post("/breaks/start", { sessionId: s.sessionId });
    await s.app.runUrgentJob(s.setNow(GAP + CHAT));
    expect(s.sent).toHaveLength(1);
    expect(s.app.monitorState.tickets.all()[0]?.state).toBe("open");
    await s.post("/breaks/end", { sessionId: s.sessionId });
    await s.app.runUrgentJob(s.setNow(GAP + CHAT + 1));
    expect(s.sent).toHaveLength(2);
  });
});
