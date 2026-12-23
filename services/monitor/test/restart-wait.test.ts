import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope, type OutboundMessage } from "@my-wife/contracts";
import {
  createApp,
  createDurableBreakStore,
  createDurableStartStore,
  createDurableTicketStores,
} from "../src/index";
import type {
  MonitoredBlock,
  BreakBackend,
  BreakEntry,
  BreakJournal,
  SessionStart,
  StoredBreak,
  StoredTicket,
  TicketBackend,
  TicketEntry,
  TicketJournal,
} from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-24T02:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const AWAY = SETTINGS["monitor.tab_away_seconds"].default;
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const CHAT = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const BREAK_SEC = SETTINGS["monitor.break_max_minutes"].default * 60;
const PER_DAY = SETTINGS["monitor.breaks_per_day"].default;
const QUOTA = SETTINGS["reason.quota_per_week"].default;
const SID = "s1";
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default * 60;
const SILENT = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;
/** When the first tab-away episode is reported; its ticket opens then. */
const OPENED = 100;

function journalOf<E>() {
  const entries = new Map<number, E>();
  let nextId = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  return {
    entries,
    append: async (entry: E) => (entries.set(++nextId, copy(entry)), nextId),
    read: async () => [...entries].map(([id, entry]) => ({ id, entry: copy(entry) })),
    remove: async (id: number) => void entries.delete(id),
  };
}

/** What outlives a `monitor` process: the database (may be down), the journals and notify. */
function world() {
  const state = { dbDown: false, breaksDown: false };
  const sent: OutboundMessage[] = [];
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const table = <R>(keyOf: (r: R) => string, down: () => boolean) => {
    const rows = new Map<string, R>();
    const db = () => {
      if (down()) throw new Error("database down");
    };
    return {
      rows,
      load: async () => (db(), copy([...rows.values()])),
      save: async (r: R) => (db(), void rows.set(keyOf(r), copy(r))),
      delete: async (key: string) => (db(), void rows.delete(key)),
    };
  };
  const tickets = table<StoredTicket>(
    (r) => r.signalRef,
    () => state.dbDown,
  );
  const breaks = table<StoredBreak>(
    (r) => r.pause.id,
    () => state.dbDown || state.breaksDown,
  );
  const starts = table<SessionStart>(
    (r) => r.sessionId,
    () => state.dbDown,
  );
  return {
    state,
    sent,
    starts,
    tickets: tickets satisfies TicketBackend,
    breaks: breaks satisfies BreakBackend,
    ticketJournal: journalOf<TicketEntry>() satisfies TicketJournal,
    breakJournal: journalOf<BreakEntry>() satisfies BreakJournal,
  };
}

/** One `monitor` process: fresh memory over the same database and journals. */
async function boot(w: ReturnType<typeof world>, bootSec: number, blocks: MonitoredBlock[] = []) {
  let nowMs = T0 + bootSec * 1000;
  const events: EventEnvelope[] = [];
  const stores = createDurableTicketStores(w.tickets, () => undefined, w.ticketJournal);
  const breaks = createDurableBreakStore(w.breaks, () => undefined, w.breakJournal);
  const starts = createDurableStartStore(w.starts, () => undefined);
  await starts.flush();
  await breaks.flush();
  await stores.tickets.flush();
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({}),
    sendUrgent: async (message) => void w.sent.push(message),
    listMonitoredBlocks: async () => blocks,
    state: { ...stores, breaks, starts },
  });
  const at = (sec: number) => {
    nowMs = T0 + sec * 1000;
    return new Date(nowMs);
  };
  const flush = async () => {
    await starts.flush();
    await breaks.flush();
    await stores.tickets.flush();
  };
  const request = async (sec: number, url: string, payload?: object) => {
    at(sec);
    const res = await app.inject({
      method: "POST",
      url,
      headers: { "x-user-id": "u1" },
      payload,
    });
    await flush();
    return { status: res.statusCode, body: res.json() };
  };
  let n = 0;
  const follow = async (sec: number, type: string, payload: object) => {
    at(sec);
    await app.onScheduleSession({
      id: `e${bootSec}-${++n}`,
      type,
      occurredAt: iso(sec),
      userId: "u1",
      schemaVersion: 1,
      payload: { sessionId: SID, taskId: "t1", ...payload },
    } as EventEnvelope);
    await flush();
  };
  const beat = (sec: number, focus: object[] = []) =>
    request(sec, "/heartbeat", { sessionId: SID, sentAt: iso(sec), events: focus });
  return {
    app,
    flush,
    follow,
    beat,
    request,
    started: (sec: number) =>
      follow(sec, "session.started", { startedAt: iso(0), monitoringProfile: "camera" }),
    paused: (sec: number) =>
      follow(sec, "session.paused", { pausedAt: iso(sec), resumeBy: iso(sec + BREAK_SEC) }),
    late: async (sec: number) => {
      const result = await app.runLateStartCheck(at(sec));
      await flush();
      return result;
    },
    /** Whether each `fault.detected` of this process was marked as overlapping an outage. */
    outage: () =>
      events
        .filter((e) => e.type === "fault.detected")
        .map((e) => (e.payload as { overlapsOutage: boolean }).overlapsOutage),
    waivers: () => app.monitorState.waivers.all(),
    urgent: async (sec: number) => {
      await app.runUrgentJob(at(sec));
      await flush();
    },
    gap: async (sec: number) => {
      const result = await app.runGapCheck(at(sec));
      await flush();
      return result;
    },
    answer: (sec: number, ticketId: string) =>
      request(sec, "/reasons", { ticketId, kind: "urgent_task" }),
    tickets: () => app.monitorState.tickets.all(),
    count: (type: string) => events.filter((e) => e.type === type).length,
    stop: () => app.close(),
  };
}

type World = ReturnType<typeof world>;
type Process = Awaited<ReturnType<typeof boot>>;

const away = (from: number, to?: number) => ({
  type: "tab_away",
  startedAt: iso(from),
  ...(to === undefined ? {} : { endedAt: iso(to) }),
  confidence: 1,
});

/** A focus session with one tab-away ticket whose urgent message went out on the web. */
async function reported(w: World) {
  const p = await boot(w, 0);
  await p.started(0);
  await p.beat(OPENED, [away(OPENED - AWAY)]);
  await p.urgent(OPENED);
  expect(w.sent).toHaveLength(1);
  return p;
}

describe("reasons before the stored tickets are loaded", () => {
  it("neither scores nor rejects an answer to a stored ticket", async () => {
    const w = world();
    const first = await reported(w);
    const { id } = first.tickets()[0]!;
    w.state.dbDown = true;
    const next = await boot(w, OPENED + 1);
    const early = await next.answer(OPENED + 2, id);
    expect([early.status, early.body.error.code]).toEqual([503, "monitor.tickets_unavailable"]);
    expect(next.count("reason.given")).toBe(0);
    w.state.dbDown = false;
    await next.flush();
    const late = await next.answer(OPENED + 3, id);
    expect(late.body.data).toMatchObject({ state: "answered", scoredAs: "honest" });
    expect(next.count("reason.given")).toBe(1);
  });

  it("scores against the reasons given before the restart once they are known", async () => {
    const w = world();
    const first = await boot(w, 0);
    await first.started(0);
    for (let i = 0; i <= QUOTA; i++) await first.beat(OPENED + i, [away(OPENED + i - AWAY)]);
    const ids = first.tickets().map((t) => t.id);
    for (const id of ids.slice(0, QUOTA)) await first.answer(OPENED + QUOTA + 1, id);
    w.state.dbDown = true;
    const next = await boot(w, OPENED + QUOTA + 2);
    expect((await next.answer(OPENED + QUOTA + 3, ids[QUOTA]!)).status).toBe(503);
    w.state.dbDown = false;
    await next.flush();
    const res = await next.answer(OPENED + QUOTA + 4, ids[QUOTA]!);
    expect(res.body.data.scoredAs).toBe("silence");
  });
});

describe("a focus session reopened before the stored tickets are loaded", () => {
  it("sends no second urgent message while the same episode continues", async () => {
    const w = world();
    await reported(w);
    w.state.dbDown = true;
    const next = await boot(w, OPENED + 1);
    await next.started(OPENED + 1);
    await next.beat(OPENED + 2, [away(OPENED - AWAY)]);
    await next.urgent(OPENED + 2);
    expect(w.sent).toHaveLength(1);
    w.state.dbDown = false;
    await next.flush();
    await next.beat(OPENED + 3, [away(OPENED - AWAY)]);
    await next.urgent(OPENED + 3);
    expect(w.sent).toHaveLength(1);
    expect(next.tickets()).toHaveLength(1);
    expect(next.count("fault.detected")).toBe(0);
  });

  it("opens a new episode only once the stored tickets are known", async () => {
    const w = world();
    w.state.dbDown = true;
    const p = await boot(w, 0);
    await p.started(0);
    await p.beat(OPENED, [away(OPENED - AWAY)]);
    expect((await p.gap(OPENED + GAP)).failed).toContain(SID);
    expect([p.tickets().length, p.count("fault.detected")]).toEqual([0, 0]);
    w.state.dbDown = false;
    await p.flush();
    expect((await p.gap(OPENED + GAP + 1)).tickets).toHaveLength(1);
    expect(p.count("fault.detected")).toBe(1);
  });

  it("keeps the end of a stored signal reported before the tickets are loaded", async () => {
    const w = world();
    await reported(w);
    w.state.dbDown = true;
    const next = await boot(w, OPENED + 1);
    await next.started(OPENED + 1);
    const signalRef = `tab_away-${SID}-${iso(OPENED - AWAY)}`;
    next.app.monitorState.signals.put({
      signalRef,
      userId: "u1",
      sessionId: SID,
      signal: "tab_away",
      occurredAt: iso(OPENED - AWAY),
    });
    await next.beat(OPENED + 5, [away(OPENED - AWAY, OPENED + 4)]);
    expect(next.count("fault.signal_ended")).toBe(1);
  });
});

/** Pauses that reach the process which restarts, or the one after it. */
const pauses: { name: string; pause: (p: Process) => Promise<unknown>; dbDown?: boolean }[] = [
  { name: "a pause of the focus session", pause: (p) => p.paused(OPENED + 5) },
  {
    name: "a manual break",
    pause: (p) => p.request(OPENED + 5, "/breaks/start", { sessionId: SID }),
  },
  {
    name: "a pause taken while the database was down",
    pause: (p) => p.paused(OPENED + 5),
    dbDown: true,
  },
];

describe("a pause that began before a restart", () => {
  it.each(pauses)("$name holds back the escalation", async ({ pause, dbDown }) => {
    const w = world();
    const first = await reported(w);
    w.state.dbDown = dbDown ?? false;
    await pause(first);
    w.state.dbDown = false;
    const next = await boot(w, OPENED + 6);
    await next.urgent(OPENED + CHAT);
    expect(w.sent).toHaveLength(1);
    expect(next.tickets()[0]?.state).toBe("open");
    expect(w.breakJournal.entries.size).toBe(0);
  });

  it("escalates once a resume ends the pause", async () => {
    const w = world();
    const first = await reported(w);
    await first.paused(OPENED + 5);
    const next = await boot(w, OPENED + 6);
    await next.follow(OPENED + 7, "session.resumed", { resumedAt: iso(OPENED + 7) });
    await next.urgent(OPENED + CHAT);
    expect(next.tickets()[0]?.state).toBe("escalated");
    expect(next.count("break.ended")).toBe(1);
  });

  it("keeps a resume heard before the pauses are loaded", async () => {
    const w = world();
    const first = await reported(w);
    await first.paused(OPENED + 5);
    w.state.breaksDown = true;
    const next = await boot(w, OPENED + 6);
    await next.follow(OPENED + 7, "session.resumed", { resumedAt: iso(OPENED + 7) });
    w.state.breaksDown = false;
    await next.flush();
    await next.urgent(OPENED + CHAT);
    expect(next.tickets()[0]?.state).toBe("escalated");
  });

  it("ends with the focus session", async () => {
    const w = world();
    const first = await reported(w);
    await first.paused(OPENED + 5);
    const next = await boot(w, OPENED + 6);
    await next.follow(OPENED + 7, "session.ended", { endedAt: iso(OPENED + 7) });
    await next.urgent(OPENED + CHAT);
    expect(next.tickets()[0]?.state).toBe("escalated");
  });

  it("delivered only after the restart still holds back the escalation", async () => {
    const w = world();
    await reported(w);
    const next = await boot(w, OPENED + 6);
    await next.paused(OPENED + 7);
    await next.urgent(OPENED + CHAT);
    expect(next.tickets()[0]?.state).toBe("open");
  });

  it("is waited for: nothing is sent while the pauses are unknown", async () => {
    const w = world();
    const first = await reported(w);
    await first.paused(OPENED + 5);
    w.state.breaksDown = true;
    const next = await boot(w, OPENED + 6);
    await next.urgent(OPENED + CHAT);
    expect(w.sent).toHaveLength(1);
    w.state.breaksDown = false;
    await next.flush();
    await next.urgent(OPENED + CHAT + 1);
    expect(w.sent).toHaveLength(1);
    expect(next.tickets()[0]?.state).toBe("open");
  });

  it("still counts manual breaks against the daily quota", async () => {
    const w = world();
    const first = await reported(w);
    for (let i = 0; i < PER_DAY; i++) {
      await first.request(OPENED + 5, "/breaks/start", { sessionId: SID });
      await first.request(OPENED + 6, "/breaks/end", { sessionId: SID });
    }
    const next = await boot(w, OPENED + 7);
    await next.started(OPENED + 7);
    const res = await next.request(OPENED + 8, "/breaks/start", { sessionId: SID });
    expect(res.body.error.code).toBe("break.quota_exceeded");
  });

  it("does not bring back a break that was never announced", async () => {
    const w = world();
    const breaks = createDurableBreakStore(w.breaks, () => undefined, w.breakJournal);
    await breaks.flush();
    w.state.dbDown = true;
    breaks.add({
      id: "b1",
      userId: "u1",
      sessionId: SID,
      kind: "manual",
      startedAt: iso(0),
      allowedUntil: iso(BREAK_SEC),
      endedAt: null,
    });
    breaks.remove("b1");
    await breaks.journaled();
    w.state.dbDown = false;
    const next = createDurableBreakStore(w.breaks, () => undefined, w.breakJournal);
    await next.flush();
    expect(next.all()).toEqual([]);
  });
});

const block: MonitoredBlock = {
  blockId: "b1",
  userId: "u1",
  title: "Study",
  startsAt: iso(0),
  endsAt: iso(3 * 3600),
  dayOff: false,
  leaveGranted: false,
};

/** Long after the silence limit counted from the time of the fact. */
const BACK = OPENED + SILENT * 2;

/**
 * `rules` counts the silence limit from the time of the fact, so a ticket this process could not
 * open in time would be silent before the prompt is seen.
 */
describe("a ticket held back until the stored state was known", () => {
  const held: { name: string; open: (p: Process, w: World) => Promise<unknown> }[] = [
    {
      name: "of a browser signal",
      open: async (p, w) => {
        await p.started(0);
        await p.beat(OPENED, [away(OPENED - AWAY)]);
        w.state.dbDown = false;
        await p.flush();
        await p.beat(BACK, [away(OPENED - AWAY)]);
      },
    },
    {
      name: "of a lost heartbeat",
      open: async (p, w) => {
        await p.started(0);
        await p.beat(OPENED);
        await p.gap(OPENED + GAP);
        w.state.dbDown = false;
        await p.flush();
        await p.gap(BACK);
      },
    },
    {
      name: "of a late start",
      open: async (p, w) => {
        await p.late(GRACE + 1);
        w.state.dbDown = false;
        await p.flush();
        await p.late(GRACE + SILENT * 2);
      },
    },
  ];

  it.each(held)("$name is marked as overlapping a platform outage", async ({ open }) => {
    const w = world();
    w.state.dbDown = true;
    const p = await boot(w, 0, [block]);
    await open(p, w);
    expect(p.outage()).toEqual([true]);
    expect(p.waivers()).toMatchObject([{ source: "platform", signalRef: expect.any(String) }]);
    // The fact keeps its own time.
    expect(Date.parse(p.tickets()[0]!.occurredAt)).toBeLessThanOrEqual(T0 + OPENED * 1000);
  });

  it("is not marked when nothing held it back", async () => {
    const w = world();
    const p = await reported(w);
    await p.late(GRACE + 1);
    expect(p.outage()).toEqual([false]);
    expect(p.waivers()).toEqual([]);
  });

  it("is not marked for a later episode", async () => {
    const w = world();
    w.state.dbDown = true;
    const p = await boot(w, 0);
    await p.started(0);
    await p.beat(OPENED, [away(OPENED - AWAY)]);
    w.state.dbDown = false;
    await p.flush();
    await p.beat(OPENED + AWAY + 1, [away(OPENED + 1)]);
    expect(p.outage()).toEqual([false]);
  });
});

describe("a late start while the pauses are unknown", () => {
  it("is sent and escalated: a late start is never paused", async () => {
    const w = world();
    w.state.breaksDown = true;
    const p = await boot(w, 0, [block]);
    await p.late(GRACE + 1);
    await p.urgent(GRACE + 1);
    expect(w.sent).toHaveLength(1);
    await p.urgent(GRACE + 1 + CHAT);
    expect(p.tickets()[0]?.state).toBe("escalated");
  });
});
