import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS } from "@my-wife/contracts";
import { createApp, createProductionDeps } from "../src/index";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  NATS_SUBJECT_PREFIX: "p",
});
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;

function setup(identity: "up" | "down" = "up", busAccepts = true) {
  const stored: string[] = [];
  const sent: string[] = [];
  const nats = {
    isClosed: () => false,
    publish: (subject: string) => void sent.push(subject),
    jetstream: () => ({
      publish: async (subject: string) => {
        if (!busAccepts) throw new Error("timeout");
        stored.push(subject);
      },
    }),
  };
  const fetchFn = vi.fn(async (url: string | URL | Request) => {
    if (identity === "down") throw new Error("down");
    const body = String(url).endsWith("/settings")
      ? { values: { "monitor.heartbeat_missing_seconds": GAP * 4 } }
      : { session: { endedAt: null, monitoringPaused: false, phase: "work" } };
    return new Response(JSON.stringify({ ok: true, data: body }));
  });
  const deps = createProductionDeps({
    nats: nats as unknown as Parameters<typeof createProductionDeps>[0]["nats"],
    prefix: config.natsSubjectPrefix,
    env: { IDENTITY_URL: "http://identity:4001", SCHEDULE_URL: "http://schedule:4004" },
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  let now = new Date("2026-11-26T03:00:00.000Z");
  const later = (sec: number) => (now = new Date(now.getTime() + sec * 1000));
  return { stored, sent, fetchFn, deps, later, clock: () => now };
}

async function started(s: ReturnType<typeof setup>) {
  const app = await createApp(config, { ...s.deps, now: s.clock });
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });
  const start = await post("/sessions/start", { taskId: null, profile: "camera", deviceId: "d" });
  return { app, post, sessionId: start.json().data.sessionId as string };
}

describe("monitor in production", () => {
  it("stores a fault on the bus and judges it by the user's settings from identity", async () => {
    const s = setup();
    const { app } = await started(s);
    await app.runGapCheck(s.later(GAP * 4 - 1));
    expect(s.stored).toEqual([]);
    await app.runGapCheck(s.later(1));
    expect(s.stored).toEqual(["p.fault.detected"]);
    expect(s.sent).toContain("p.monitor.session_started");
    expect(s.fetchFn).toHaveBeenCalledWith(
      "http://identity:4001/settings",
      expect.objectContaining({ headers: { "x-user-id": "u1" } }),
    );
  });

  it("opens no ticket while the bus does not take the fault", async () => {
    const s = setup("up", false);
    const { app } = await started(s);
    const res = await app.runGapCheck(s.later(GAP * 10));
    expect(res.failed).toHaveLength(1);
    expect(app.monitorState.tickets.all()).toEqual([]);
  });

  it("judges nothing by default values while identity is down, and still takes heartbeats", async () => {
    const s = setup("down");
    const { app, post, sessionId } = await started(s);
    const beat = await post("/heartbeat", {
      sessionId,
      sentAt: s.clock().toISOString(),
      events: [
        { type: "yawn", startedAt: s.clock().toISOString(), confidence: 1 },
        { type: "tab_away", startedAt: s.clock().toISOString(), confidence: 1 },
      ],
    });
    expect(beat.statusCode).toBe(200);
    await app.runGapCheck(s.later(GAP * 10));
    expect(s.stored).toEqual([]);
  });

  it.each([
    [{ endedAt: null, monitoringPaused: false, phase: "work" }, 200, "running"],
    [{ endedAt: null, monitoringPaused: true, phase: "work" }, 200, "paused"],
    [{ endedAt: null, monitoringPaused: true, phase: "break" }, 200, "paused"],
    [{ endedAt: "2026-11-26T03:00:00.000Z", monitoringPaused: false, phase: "done" }, 200, "over"],
  ])("reads the schedule session %j (HTTP %i) as %s", async (session, status, expected) => {
    const fetchFn = vi.fn(async () => Response.json({ ok: true, data: { session } }, { status }));
    const read = createProductionDeps({
      nats: {} as never,
      prefix: "",
      env: {},
      fetchFn: fetchFn as unknown as typeof fetch,
    }).readFocusSession!;
    expect(await read("u1", "s1")).toBe(expected);
  });

  it("takes only schedule's own 'not found' as a lost session", async () => {
    const reader = (status: number, code: string) =>
      createProductionDeps({
        nats: {} as never,
        prefix: "",
        env: {},
        fetchFn: (async () =>
          Response.json({ ok: false, error: { code } }, { status })) as typeof fetch,
      }).readFocusSession!("u1", "s1");
    await expect(reader(404, "schedule.session_not_found")).resolves.toBe("over");
    await expect(reader(404, "Not Found")).rejects.toThrow();
    await expect(reader(500, "schedule.session_not_found")).rejects.toThrow();
  });
});
