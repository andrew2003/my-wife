import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import {
  createApp,
  createDurableStartStore,
  SessionUnknownError,
  type MonitoredBlock,
} from "../src/index";
import type { SessionStart, StartBackend, StartEntry, StartJournal } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-23T02:00:00.000Z");
const MIN = 60_000;
const iso = (min: number) => new Date(T0 + min * MIN).toISOString();
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default;

const block: MonitoredBlock = {
  blockId: "b1",
  userId: "u1",
  title: "Study",
  startsAt: iso(0),
  endsAt: iso(60),
  dayOff: false,
  leaveGranted: false,
};

/** What outlives a `monitor` process: the database (may be down) and the journal. */
function world() {
  const rows = new Map<string, SessionStart>();
  const entries = new Map<number, StartEntry>();
  const state = { dbDown: false, journalDown: false, nextId: 0 };
  const db = () => {
    if (state.dbDown) throw new Error("database down");
  };
  const log = () => {
    if (state.journalDown) throw new Error("journal down");
  };
  const backend: StartBackend = {
    load: async () => {
      db();
      return [...rows.values()].map((r) => ({ ...r }));
    },
    save: async (s) => {
      db();
      rows.set(s.sessionId, { ...s });
    },
    delete: async (id) => {
      db();
      rows.delete(id);
    },
  };
  const journal: StartJournal = {
    append: async (entry) => {
      log();
      entries.set(++state.nextId, { ...entry });
      return state.nextId;
    },
    read: async () => {
      log();
      return [...entries].map(([id, entry]) => ({ id, entry }));
    },
    remove: async (id) => {
      log();
      entries.delete(id);
    },
  };
  return { rows, entries, state, backend, journal };
}

type World = ReturnType<typeof world>;

/** One `monitor` process started at `bootMin`. `ended` is what `schedule` knows about ends. */
async function boot(w: World, bootMin: number, ended: Record<string, number> = {}) {
  let nowMs = T0 + bootMin * MIN;
  const events: EventEnvelope[] = [];
  const starts = createDurableStartStore(w.backend, () => undefined, w.journal);
  await starts.flush();
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({}),
    sendUrgent: async () => {},
    listMonitoredBlocks: async () => [block],
    readSessionOutcome: async (_userId: string, id: string) => {
      const end = ended[id];
      if (end === undefined) throw new SessionUnknownError();
      return {
        endedAt: iso(end),
        plannedEndAt: iso(600),
        pomodoroIndex: 1,
        pomodoroCount: 1,
        stopReason: null,
      };
    },
    state: { starts },
  });
  const post = (url: string, payload: object, userId: string) =>
    app.inject({ method: "POST", url, headers: { "x-user-id": userId }, payload });
  return {
    starts,
    open: async (min: number, sessionId = "s1", profile = "camera", userId = "u1") => {
      nowMs = T0 + min * MIN;
      await app.onScheduleSession({
        id: `session.started-${sessionId}`,
        type: "session.started",
        userId,
        occurredAt: iso(min),
        schemaVersion: 1,
        payload: { sessionId, taskId: "t1", startedAt: iso(min), monitoringProfile: profile },
      } as unknown as EventEnvelope);
    },
    beat: async (min: number, sessionId = "s1", userId = "u1") => {
      nowMs = T0 + min * MIN;
      await post("/heartbeat", { sessionId, sentAt: iso(min), events: [] }, userId);
    },
    startDirect: async (min: number) => {
      nowMs = T0 + min * MIN;
      const res = await post(
        "/sessions/start",
        { taskId: "t1", profile: "checklist_only", deviceId: "dev-a" },
        "u1",
      );
      return res.json().data.sessionId as string;
    },
    check: async (min: number) => {
      nowMs = T0 + min * MIN;
      await starts.flush();
      return app.runLateStartCheck(new Date(nowMs));
    },
    faults: () =>
      events
        .filter((e) => e.type === "fault.detected")
        .map((e) => (e.payload as { signalRef: string }).signalRef),
    stop: () => app.close(),
  };
}

type Process = Awaited<ReturnType<typeof boot>>;

interface Case {
  name: string;
  /** The database goes down before this. */
  healthy?: (p: Process) => Promise<unknown>;
  outage: (p: Process) => Promise<unknown>;
  /** The database is still down when the next process starts. */
  downAtBoot?: boolean;
  after?: (p: Process) => Promise<unknown>;
  ended?: Record<string, number>;
  faults: string[];
}

const onTime = async (p: Process) => {
  await p.open(0);
  await p.beat(1);
};

const cases: Case[] = [
  { name: "camera session started on time", outage: onTime, faults: [] },
  { name: "database still down after the restart", outage: onTime, downAtBoot: true, faults: [] },
  { name: "phone checklist session", outage: (p) => p.open(0, "s1", "checklist_only"), faults: [] },
  { name: "start through the monitor route", outage: (p) => p.startDirect(0), faults: [] },
  {
    name: "session running since before the block",
    outage: (p) => p.open(-20, "s1", "none"),
    faults: [],
  },
  {
    name: "only the first camera signal made during the outage",
    healthy: (p) => p.open(0),
    outage: (p) => p.beat(1),
    faults: [],
  },
  {
    name: "first camera signal within the grace time, after the restart",
    outage: (p) => p.open(0),
    downAtBoot: true,
    after: (p) => p.beat(GRACE),
    faults: [],
  },
  {
    name: "first camera signal after the grace time",
    outage: (p) => p.open(0),
    after: (p) => p.beat(GRACE + 1),
    faults: ["late_start-b1"],
  },
  { name: "no camera signal at all", outage: (p) => p.open(0), faults: ["late_start-b1"] },
  { name: "no session", outage: async () => {}, faults: ["late_start-b1"] },
  {
    name: "a heartbeat of an unknown session creates no start",
    outage: async () => {},
    downAtBoot: true,
    after: (p) => p.beat(3, "made-up"),
    faults: ["late_start-b1"],
  },
  {
    name: "only another user started",
    outage: (p) => p.open(0, "s2", "checklist_only", "u2"),
    faults: ["late_start-b1"],
  },
  {
    name: "schedule says the recovered session ended before the block",
    outage: (p) => p.open(-40, "s1", "checklist_only"),
    ended: { s1: -10 },
    faults: ["late_start-b1"],
  },
];

describe("a session start made while the database is down", () => {
  it.each(cases)("$name", async ({ healthy, outage, downAtBoot, after, ended, faults }) => {
    const w = world();
    const first = await boot(w, -60);
    await healthy?.(first);
    await first.starts.flush();
    w.state.dbDown = true;
    await outage(first);
    // The process dies: nothing more of its memory reaches the database.
    w.state.dbDown = downAtBoot ?? false;
    const next = await boot(w, 2, ended);
    await after?.(next);
    w.state.dbDown = false;
    await next.check(31);
    expect(next.faults()).toEqual(faults);
  });

  it("is kept over two restarts that both happen during the outage", async () => {
    const w = world();
    const first = await boot(w, -60);
    w.state.dbDown = true;
    await onTime(first);
    await (await boot(w, 2)).stop();
    const next = await boot(w, 3);
    w.state.dbDown = false;
    await next.check(31);
    expect(next.faults()).toEqual([]);
  });

  it("is kept when the process booted during the outage", async () => {
    const w = world();
    w.state.dbDown = true;
    await onTime(await boot(w, -60));
    const next = await boot(w, 2);
    w.state.dbDown = false;
    await next.check(31);
    expect(next.faults()).toEqual([]);
  });

  it("leaves nothing in the journal once the database has it", async () => {
    const w = world();
    const p = await boot(w, -60);
    await onTime(p);
    await p.starts.flush();
    expect(w.entries.size).toBe(0);
    w.state.dbDown = true;
    await p.open(10, "s2");
    await p.beat(11, "s2");
    expect(w.entries.size).toBeGreaterThan(0);
    w.state.dbDown = false;
    await p.starts.flush();
    expect(w.entries.size).toBe(0);
    expect(w.rows.get("s2")?.startedAt).toBe(iso(11));
  });

  it("removes what an earlier process left once it is stored", async () => {
    const w = world();
    const first = await boot(w, -60);
    w.state.dbDown = true;
    await onTime(first);
    w.state.dbDown = false;
    await (await boot(w, 2)).starts.flush();
    expect(w.rows.get("s1")?.startedAt).toBe(iso(1));
    expect(w.entries.size).toBe(0);
  });

  it("still stores starts while the journal is down", async () => {
    const w = world();
    w.state.journalDown = true;
    const p = await boot(w, -60);
    // Nothing is judged ready until the journal was read.
    expect(p.starts.ready()).toBe(false);
    await onTime(p);
    w.state.journalDown = false;
    await p.starts.flush();
    expect(w.rows.get("s1")?.startedAt).toBe(iso(1));
  });
});
