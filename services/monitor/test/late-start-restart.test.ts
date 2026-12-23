import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import {
  createApp,
  createDurableStartStore,
  createSessionOutcomeReader,
  SessionUnknownError,
  type MonitoredBlock,
} from "../src/index";
import type { SessionStart, StartBackend } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-23T02:00:00.000Z");
const MIN = 60_000;
const iso = (min: number) => new Date(T0 + min * MIN).toISOString();
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default;

const block = (from = 0, id = "b1", userId = "u1"): MonitoredBlock => ({
  blockId: id,
  userId,
  title: "Study",
  startsAt: iso(from),
  endsAt: iso(from + 60),
  dayOff: false,
  leaveGranted: false,
});

/** The database: the only thing that outlives a `monitor` process. */
function database() {
  const rows = new Map<string, SessionStart>();
  let down = false;
  const check = () => {
    if (down) throw new Error("database down");
  };
  const backend: StartBackend = {
    load: async () => {
      check();
      return [...rows.values()].map((r) => ({ ...r }));
    },
    save: async (s) => {
      check();
      rows.set(s.sessionId, { ...s });
    },
    delete: async (id) => {
      check();
      rows.delete(id);
    },
  };
  return { rows, backend, setDown: (value: boolean) => void (down = value) };
}

/** What `schedule` answers about a focus session; `null` end means it still runs or is paused. */
interface Schedule {
  down?: boolean;
  sessions: Record<string, { endedAt: number | null; paused?: boolean }>;
}

const schedulePorts = (schedule: Schedule) => {
  const find = (id: string) => {
    if (schedule.down) throw new Error("schedule down");
    return schedule.sessions[id];
  };
  return {
    readSessionOutcome: async (_userId: string, id: string) => {
      const s = find(id);
      if (!s) throw new SessionUnknownError();
      return {
        endedAt: s.endedAt === null ? null : iso(s.endedAt),
        plannedEndAt: iso(600),
        pomodoroIndex: 1,
        pomodoroCount: 1,
        stopReason: null,
      };
    },
    readFocusSession: async (_userId: string, id: string) => {
      const s = find(id);
      if (!s || s.endedAt !== null) return "over" as const;
      return s.paused ? ("paused" as const) : ("running" as const);
    },
  };
};

/** One `monitor` process started at `bootMin`: fresh memory over the same database. */
async function boot(
  db: ReturnType<typeof database>,
  bootMin: number,
  blocks = [block()],
  schedule?: Schedule,
) {
  let nowMs = T0 + bootMin * MIN;
  const events: EventEnvelope[] = [];
  const starts = createDurableStartStore(db.backend, () => undefined);
  await starts.flush();
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({}),
    sendUrgent: async () => {},
    listMonitoredBlocks: async (now) =>
      blocks.filter((b) => Date.parse(b.startsAt) <= +now && Date.parse(b.endsAt) > +now),
    state: { starts },
    ...(schedule ? schedulePorts(schedule) : {}),
  });
  const setNow = (min: number) => void (nowMs = T0 + min * MIN);
  const post = (url: string, payload: object, userId = "u1") =>
    app.inject({ method: "POST", url, headers: { "x-user-id": userId }, payload });
  const scheduleEvent = async (min: number, type: string, payload: object, userId = "u1") => {
    setNow(min);
    await app.onScheduleSession({
      id: `${type}-${min}`,
      type,
      userId,
      occurredAt: iso(min),
      schemaVersion: 1,
      payload,
    } as unknown as EventEnvelope);
    await starts.flush();
  };
  return {
    app,
    starts,
    setNow,
    open: (min: number, sessionId = "s1", profile = "camera", userId = "u1") =>
      scheduleEvent(
        min,
        "session.started",
        { sessionId, taskId: "t1", startedAt: iso(min), monitoringProfile: profile },
        userId,
      ),
    ended: (min: number, sessionId = "s1") =>
      scheduleEvent(min, "session.ended", { sessionId, taskId: "t1", endedAt: iso(min) }),
    beat: async (min: number, sessionId = "s1", userId = "u1") => {
      setNow(min);
      await post("/heartbeat", { sessionId, sentAt: iso(min), events: [] }, userId);
      await starts.flush();
    },
    startDirect: async (min: number) => {
      setNow(min);
      const res = await post("/sessions/start", {
        taskId: "t1",
        profile: "camera",
        deviceId: "dev-a",
      });
      await starts.flush();
      return res.json().data.sessionId as string;
    },
    check: async (min: number) => {
      setNow(min);
      return app.runLateStartCheck(new Date(T0 + min * MIN));
    },
    faults: () =>
      events
        .filter((e) => e.type === "fault.detected")
        .map((e) => e.payload as { signalRef: string; block?: { actualAt: string | null } }),
    stop: () => app.close(),
  };
}

type Process = Awaited<ReturnType<typeof boot>>;

interface Case {
  name: string;
  before: (p: Process) => Promise<unknown>;
  /** Minute at which the next process starts. */
  restartAt: number;
  after?: (p: Process) => Promise<unknown>;
  faults: string[];
}

const onTime = async (p: Process) => {
  await p.open(0);
  await p.beat(1);
};

const cases: Case[] = [
  {
    name: "started on time, restart within the grace time",
    before: onTime,
    restartAt: 2,
    faults: [],
  },
  { name: "started on time, restart after it", before: onTime, restartAt: 30, faults: [] },
  {
    name: "started through the monitor route, restart while the block runs",
    before: (p) => p.startDirect(0).then((id) => p.beat(1, id)),
    restartAt: 30,
    faults: [],
  },
  {
    name: "phone checklist session started on time",
    before: (p) => p.open(0, "s1", "checklist_only"),
    restartAt: 30,
    faults: [],
  },
  {
    name: "session running since before the block, restart while the block runs",
    before: async (p) => {
      await p.open(-20);
      await p.beat(-19);
    },
    restartAt: 3,
    faults: [],
  },
  {
    name: "session still reporting, restart before the block starts",
    before: async (p) => {
      await p.open(-20);
      await p.beat(-19);
    },
    restartAt: -5,
    after: (p) => p.beat(1),
    faults: [],
  },
  {
    name: "session silent since a restart before the block",
    before: async (p) => {
      await p.open(-20);
      await p.beat(-19);
    },
    restartAt: -5,
    faults: ["late_start-b1"],
  },
  {
    name: "first camera signal within the grace time, after the restart",
    before: (p) => p.open(0),
    restartAt: 1,
    after: (p) => p.beat(2),
    faults: [],
  },
  {
    name: "first camera signal after the grace time, after the restart",
    before: (p) => p.open(0),
    restartAt: 1,
    after: (p) => p.beat(GRACE + 1),
    faults: ["late_start-b1"],
  },
  {
    name: "start event delivered again after the restart",
    before: onTime,
    restartAt: 30,
    after: (p) => p.open(0),
    faults: [],
  },
  {
    name: "block never started",
    before: async () => {},
    restartAt: 2,
    faults: ["late_start-b1"],
  },
  {
    name: "session opened without any camera signal",
    before: (p) => p.open(0),
    restartAt: 2,
    faults: ["late_start-b1"],
  },
  {
    name: "block started after the grace time",
    before: async (p) => {
      await p.open(GRACE + 1);
      await p.beat(GRACE + 1);
    },
    restartAt: 30,
    faults: ["late_start-b1"],
  },
  {
    name: "session ended before the block",
    before: async (p) => {
      await p.open(-40);
      await p.beat(-39);
      await p.ended(-10);
    },
    restartAt: 2,
    faults: ["late_start-b1"],
  },
  {
    name: "session ended before the block, told after the restart",
    before: async (p) => {
      await p.open(-40);
      await p.beat(-39);
    },
    restartAt: 2,
    after: (p) => p.ended(-10),
    faults: ["late_start-b1"],
  },
  {
    name: "only another user started",
    before: async (p) => {
      await p.open(0, "s2", "camera", "u2");
      await p.beat(1, "s2", "u2");
    },
    restartAt: 2,
    faults: ["late_start-b1"],
  },
];

describe("late_start across a restart", () => {
  it.each(cases)("$name", async ({ before, restartAt, after, faults }) => {
    const db = database();
    const first = await boot(db, Math.min(-60, restartAt));
    await before(first);
    await first.stop();
    const next = await boot(db, restartAt);
    await after?.(next);
    await next.check(31);
    expect(next.faults().map((f) => f.signalRef)).toEqual(faults);
  });

  it("names the late start of a block from before the restart", async () => {
    const db = database();
    const first = await boot(db, -60);
    await first.open(10);
    await first.beat(10);
    const next = await boot(db, 30);
    await next.check(31);
    expect(next.faults()[0]?.block?.actualAt).toBe(iso(10));
  });

  it("does not let a session that was never ended excuse a later block", async () => {
    const db = database();
    const first = await boot(db, -60);
    await onTime(first);
    const next = await boot(db, 30, [block(120, "b2")]);
    await next.check(120 + GRACE);
    expect(next.faults().map((f) => f.signalRef)).toEqual(["late_start-b2"]);
  });

  it("closes the lost session when a new one is opened", async () => {
    const db = database();
    const first = await boot(db, -60);
    await onTime(first);
    const next = await boot(db, 80, [block(120, "b2")]);
    await next.open(90, "s2", "none");
    await next.ended(100, "s2");
    expect(db.rows.get("s1")?.endedAt).toBe(iso(90));
    await next.check(120 + GRACE);
    expect(next.faults().map((f) => f.signalRef)).toEqual(["late_start-b2"]);
  });

  it("drops ended sessions of earlier days", async () => {
    const db = database();
    const first = await boot(db, -60);
    await onTime(first);
    await first.ended(2);
    await first.open(3 * 24 * 60, "s2");
    expect([...db.rows.keys()]).toEqual(["s2"]);
  });

  it("judges nothing until the stored sessions are known", async () => {
    const db = database();
    const first = await boot(db, -60, [block(), block(0, "b2", "u2")]);
    await onTime(first);
    db.setDown(true);
    const next = await boot(db, 30, [block(), block(0, "b2", "u2")]);
    expect((await next.check(31)).failed).toEqual(["b1", "b2"]);
    expect(next.faults()).toEqual([]);
    db.setDown(false);
    await next.starts.flush();
    await next.check(32);
    expect(next.faults().map((f) => f.signalRef)).toEqual(["late_start-b2"]);
  });
});

describe("late_start for a session lost across a restart", () => {
  const LATER = 120;
  const later = [block(LATER, "b2")];
  const refs = (p: Process) => p.faults().map((f) => f.signalRef);

  /** Opens `s1` in one process, then returns the database for the next ones. */
  const lost = async (profile: string, openAt = -20, beatAt?: number) => {
    const db = database();
    const first = await boot(db, -60);
    await first.open(openAt, "s1", profile);
    if (beatAt !== undefined) await first.beat(beatAt);
    await first.stop();
    return db;
  };

  it("is not excused again by every later restart", async () => {
    const db = await lost("camera", -20, -19);
    await (await boot(db, -10, later)).stop();
    const next = await boot(db, LATER + 2, later);
    await next.check(LATER + GRACE);
    expect(refs(next)).toEqual(["late_start-b2"]);
  });

  it("is judged when schedule says the lost session ended before the block", async () => {
    const db = await lost("camera", -20, -19);
    const next = await boot(db, 2, [block()], { sessions: { s1: { endedAt: -10 } } });
    await next.check(31);
    expect(refs(next)).toEqual(["late_start-b1"]);
    await next.starts.flush();
    expect(db.rows.get("s1")?.endedAt).toBe(iso(-10));
  });

  it("is judged when schedule no longer knows it and the block is after the restart", async () => {
    const db = await lost("checklist_only");
    const next = await boot(db, -5, [block()], { sessions: {} });
    await next.check(31);
    expect(refs(next)).toEqual(["late_start-b1"]);
  });

  it("is excused when schedule says it ended after the block started", async () => {
    const db = await lost("checklist_only");
    const next = await boot(db, -5, [block()], { sessions: { s1: { endedAt: 20 } } });
    await next.check(31);
    expect(refs(next)).toEqual([]);
  });

  it.each(["checklist_only", "none", "offline_checkin"])(
    "raises nothing for a running %s session after restarts before the block",
    async (profile) => {
      const db = await lost(profile);
      const running = { sessions: { s1: { endedAt: null } } };
      await (await boot(db, -10, [block()], running)).stop();
      const next = await boot(db, -5, [block()], running);
      await next.check(31);
      expect(refs(next)).toEqual([]);
    },
  );

  it("raises nothing for a paused camera session after a restart before the block", async () => {
    const db = await lost("camera", -20, -19);
    const next = await boot(db, -5, [block()], {
      sessions: { s1: { endedAt: null, paused: true } },
    });
    await next.check(31);
    expect(refs(next)).toEqual([]);
  });

  it("still judges a camera session that stopped reporting while its work clock runs", async () => {
    const db = await lost("camera", -20, -19);
    const next = await boot(db, -5, [block()], { sessions: { s1: { endedAt: null } } });
    await next.check(31);
    expect(refs(next)).toEqual(["late_start-b1"]);
  });

  it("keeps a heartbeat heard after one restart over the next one", async () => {
    const db = await lost("camera", -20, -19);
    const second = await boot(db, -10);
    await second.beat(1);
    await second.stop();
    const next = await boot(db, 20);
    await next.check(31);
    expect(refs(next)).toEqual([]);
  });

  it("forgets the loss of a session that is held again", async () => {
    const db = await lost("camera", -20, -19);
    const second = await boot(db, -10);
    await second.open(-20);
    await second.beat(-9);
    await second.stop();
    const next = await boot(db, 3);
    await next.check(31);
    expect(refs(next)).toEqual([]);
  });

  it("waits while schedule cannot be asked about the lost session", async () => {
    const db = await lost("checklist_only");
    const schedule: Schedule = { down: true, sessions: { s1: { endedAt: null } } };
    const next = await boot(db, -5, [block()], schedule);
    expect((await next.check(31)).failed).toEqual(["b1"]);
    expect(refs(next)).toEqual([]);
    schedule.down = false;
    expect((await next.check(32)).failed).toEqual([]);
    expect(refs(next)).toEqual([]);
  });

  it("reports a session schedule does not have apart from a schedule that fails", async () => {
    const reader = (status: number, body: object) =>
      createSessionOutcomeReader(
        "http://schedule",
        (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
      )("u1", "s1");
    await expect(
      reader(404, { ok: false, error: { code: "schedule.session_not_found" } }),
    ).rejects.toBeInstanceOf(SessionUnknownError);
    await expect(reader(404, { ok: false })).rejects.not.toBeInstanceOf(SessionUnknownError);
  });
});
