import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp, type MonitoredBlock } from "../src/index";
import en from "../src/locales/en.json";
import vi from "../src/locales/vi.json";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-15T02:00:00.000Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN);
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default;

const block = (over: Partial<MonitoredBlock> = {}): MonitoredBlock => ({
  blockId: "b1",
  userId: "u1",
  startsAt: at(0).toISOString(),
  endsAt: at(60).toISOString(),
  dayOff: false,
  leaveGranted: false,
  ...over,
});

async function setup(blocks: MonitoredBlock[], settings: Record<string, unknown> = {}) {
  let nowMs = T0;
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    listMonitoredBlocks: async () => blocks,
  });
  const start = (payload: Record<string, unknown> = {}) =>
    app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: { "x-user-id": "u1" },
      payload: { taskId: "t1", profile: "camera", deviceId: "dev-a", ...payload },
    });
  const heartbeat = async (sessionId: string) =>
    app.inject({
      method: "POST",
      url: "/heartbeat",
      headers: { "x-user-id": "u1" },
      payload: { sessionId, sentAt: new Date(nowMs).toISOString(), events: [] },
    });
  const faults = () => events.filter((e) => e.type === "fault.detected");
  return {
    app,
    events,
    start,
    heartbeat,
    faults,
    setNow: (min: number) => void (nowMs = T0 + min * MIN),
  };
}

describe("camera permission blocked on start", () => {
  it("refuses to start, warns, and emits no session", async () => {
    const s = await setup([block()]);
    const res = await s.start({ cameraPermission: "blocked" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: "camera.permission_blocked",
        details: { messageKey: "monitor.camera.blocked_warning" },
      },
    });
    expect(s.app.monitorState.sessions.allActive()).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it("creates a late_start signal after the grace period", async () => {
    const s = await setup([block()]);
    await s.start({ cameraPermission: "blocked" });
    await s.app.runLateStartCheck(at(GRACE - 1));
    expect(s.faults()).toHaveLength(0);
    await s.app.runLateStartCheck(at(GRACE));
    expect(s.faults()).toHaveLength(1);
    expect(s.faults()[0]).toMatchObject({
      userId: "u1",
      payload: {
        signalRef: "late_start-b1",
        type: "late_start",
        occurredAt: at(0).toISOString(),
        reason: "none",
        overlapsOutage: false,
      },
    });
    expect(s.app.monitorState.tickets.all()).toHaveLength(1);
    expect(s.app.monitorState.urgent.all()[0]?.message.key).toBe("monitor.urgent.late_start");
  });

  it("is idempotent: a second run adds nothing", async () => {
    const s = await setup([block()]);
    await s.app.runLateStartCheck(at(GRACE + 1));
    await s.app.runLateStartCheck(at(GRACE + 2));
    expect(s.faults()).toHaveLength(1);
    expect(s.app.monitorState.tickets.all()).toHaveLength(1);
  });

  it("reads the grace period from the user's setting", async () => {
    const s = await setup([block()], { "monitor.late_start_grace_minutes": 10 });
    await s.app.runLateStartCheck(at(9));
    expect(s.faults()).toHaveLength(0);
    await s.app.runLateStartCheck(at(10));
    expect(s.faults()).toHaveLength(1);
  });

  it("does not refuse a camera session when the permission is granted or unreported", async () => {
    const s = await setup([]);
    expect((await s.start({ cameraPermission: "granted" })).statusCode).toBe(200);
  });
});

describe("a camera block counts as started only after the first camera signal", () => {
  it("a camera session without any signal does not prevent late_start", async () => {
    const s = await setup([block()]);
    s.setNow(1);
    expect((await s.start()).statusCode).toBe(200);
    await s.app.runLateStartCheck(at(GRACE + 1));
    expect(s.faults()).toHaveLength(1);
  });

  it("a camera signal within the grace period counts the block as started on time", async () => {
    const s = await setup([block()]);
    s.setNow(1);
    const id = (await s.start()).json().data.sessionId;
    s.setNow(GRACE - 1);
    expect((await s.heartbeat(id)).statusCode).toBe(200);
    await s.app.runLateStartCheck(at(GRACE + 1));
    expect(s.faults()).toHaveLength(0);
  });

  it("a camera signal after the grace period does not undo the fault", async () => {
    const s = await setup([block()]);
    const id = (await s.start()).json().data.sessionId;
    await s.app.runLateStartCheck(at(GRACE));
    s.setNow(GRACE + 3);
    await s.heartbeat(id);
    await s.app.runLateStartCheck(at(GRACE + 4));
    expect(s.faults()).toHaveLength(1);
  });

  it("a signal late for the grace period is still late when the check runs afterwards", async () => {
    const s = await setup([block()]);
    s.setNow(1);
    const id = (await s.start()).json().data.sessionId;
    s.setNow(GRACE + 3);
    await s.heartbeat(id);
    await s.app.runLateStartCheck(at(GRACE + 4));
    expect(s.faults()).toHaveLength(1);
  });

  it("keeps the first camera signal time on the stored session", async () => {
    const s = await setup([block()]);
    const id = (await s.start()).json().data.sessionId;
    s.setNow(2);
    await s.heartbeat(id);
    s.setNow(5);
    await s.heartbeat(id);
    expect(s.app.monitorState.sessions.get("u1", id)?.firstSignalAt).toBe(at(2).toISOString());
  });

  it("uses the user's grace setting for the signal deadline", async () => {
    const s = await setup([block()], { "monitor.late_start_grace_minutes": 10 });
    s.setNow(1);
    const id = (await s.start()).json().data.sessionId;
    s.setNow(9);
    await s.heartbeat(id);
    await s.app.runLateStartCheck(at(11));
    expect(s.faults()).toHaveLength(0);
  });

  it("under a system incident the fault carries overlapsOutage so rules waives it", async () => {
    let nowMs = T0;
    const events: EventEnvelope[] = [];
    const app = await createApp(config, {
      now: () => new Date(nowMs),
      publish: (e: EventEnvelope) => void events.push(e),
      listMonitoredBlocks: async () => [block()],
      listOutages: async () => [
        {
          id: "o1",
          source: "platform",
          startedAt: at(0).toISOString(),
          endedAt: at(GRACE).toISOString(),
        },
      ],
    });
    nowMs = at(GRACE).getTime();
    await app.runLateStartCheck(at(GRACE));
    expect(events.find((e) => e.type === "fault.detected")?.payload).toMatchObject({
      overlapsOutage: true,
    });
  });
});

describe("no late_start when the camera is not mandatory or the block is excused", () => {
  it.each(["checklist_only", "no_camera", "graduated"])(
    "supervision level %s creates no late_start",
    async (level) => {
      const s = await setup([block()], { "monitor.supervision_level": level });
      await s.app.runLateStartCheck(at(GRACE + 1));
      expect(s.faults()).toHaveLength(0);
    },
  );

  it("a stored supervision level wins over the setting", async () => {
    const s = await setup([block()], { "monitor.supervision_level": "full" });
    s.app.monitorState.supervision.set("u1", { level: "checklist_only", cleanWeeks: 0 } as never);
    await s.app.runLateStartCheck(at(GRACE + 1));
    expect(s.faults()).toHaveLength(0);
  });

  it("a blocked camera at a lower level does not refuse the session", async () => {
    const s = await setup([], { "monitor.supervision_level": "checklist_only" });
    expect((await s.start({ cameraPermission: "blocked" })).statusCode).toBe(200);
  });

  it("a phone checklist session counts as a running session without a camera signal", async () => {
    const s = await setup([block()]);
    await s.start({ profile: "checklist_only", deviceId: "phone" });
    await s.app.runLateStartCheck(at(GRACE + 1));
    expect(s.faults()).toHaveLength(0);
  });

  it("a day off creates no late_start", async () => {
    const s = await setup([block({ dayOff: true })]);
    await s.app.runLateStartCheck(at(GRACE + 1));
    expect(s.faults()).toHaveLength(0);
  });

  it("a granted leave creates no late_start", async () => {
    const s = await setup([block({ leaveGranted: true })]);
    await s.app.runLateStartCheck(at(GRACE + 1));
    expect(s.faults()).toHaveLength(0);
  });
});

describe("late_start and platform outages", () => {
  it("flags overlapsOutage when an outage covers the block start", async () => {
    let nowMs = T0;
    const events: EventEnvelope[] = [];
    const app = await createApp(config, {
      now: () => new Date(nowMs),
      publish: (e: EventEnvelope) => void events.push(e),
      listMonitoredBlocks: async () => [block()],
      listOutages: async () => [
        {
          id: "o1",
          source: "platform",
          startedAt: at(-1).toISOString(),
          endedAt: at(3).toISOString(),
        },
      ],
    });
    nowMs = at(GRACE).getTime();
    await app.runLateStartCheck(at(GRACE));
    expect(events.find((e) => e.type === "fault.detected")?.payload).toMatchObject({
      overlapsOutage: true,
    });
  });
});

describe("late_start locale keys", () => {
  it("exist in en and vi", () => {
    for (const key of ["monitor.urgent.late_start", "monitor.camera.blocked_warning"]) {
      expect(en).toHaveProperty([key]);
      expect(vi).toHaveProperty([key]);
    }
  });
});
