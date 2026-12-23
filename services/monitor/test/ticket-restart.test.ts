import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope, type OutboundMessage } from "@my-wife/contracts";
import {
  createApp,
  createDurableStartStore,
  createDurableTicketStores,
  type MonitoredBlock,
} from "../src/index";
import type {
  SessionStart,
  StartBackend,
  StoredTicket,
  TicketBackend,
  TicketEntry,
  TicketJournal,
} from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-24T02:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const GRACE = SETTINGS["monitor.late_start_grace_minutes"].default * 60;
const CHAT = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const SILENT = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;
/** The first check at which the block of minute 0 is late. */
const LATE = GRACE + 1;

const block = (id = "b1"): MonitoredBlock => ({
  blockId: id,
  userId: "u1",
  title: "Study",
  startsAt: iso(0),
  endsAt: iso(3 * 3600),
  dayOff: false,
  leaveGranted: false,
});

/** What outlives a `monitor` process: the database (may be down), the journal and notify. */
function world() {
  const rows = new Map<string, StoredTicket>();
  const starts = new Map<string, SessionStart>();
  const entries = new Map<number, TicketEntry>();
  const state = { dbDown: false, nextId: 0 };
  const sent: { at: number; message: OutboundMessage }[] = [];
  const db = () => {
    if (state.dbDown) throw new Error("database down");
  };
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const backend: TicketBackend = {
    load: async () => (db(), copy([...rows.values()])),
    save: async (r) => (db(), void rows.set(r.signalRef, copy(r))),
    delete: async (ref) => (db(), void rows.delete(ref)),
  };
  const startBackend: StartBackend = {
    load: async () => (db(), copy([...starts.values()])),
    save: async (s) => (db(), void starts.set(s.sessionId, copy(s))),
    delete: async (id) => (db(), void starts.delete(id)),
  };
  const journal: TicketJournal = {
    append: async (entry) => {
      entries.set(++state.nextId, copy(entry));
      return state.nextId;
    },
    read: async () => [...entries].map(([id, entry]) => ({ id, entry: copy(entry) })),
    remove: async (id) => void entries.delete(id),
  };
  return { rows, entries, state, sent, backend, startBackend, journal };
}

type World = ReturnType<typeof world>;

/** One `monitor` process: fresh memory over the same database and journal. */
async function boot(w: World, bootSec: number, blocks = [block()]) {
  let nowMs = T0 + bootSec * 1000;
  const events: EventEnvelope[] = [];
  const starts = createDurableStartStore(w.startBackend, () => undefined);
  const stores = createDurableTicketStores(w.backend, () => undefined, w.journal);
  await starts.flush();
  await stores.tickets.flush();
  const app = await createApp(config, {
    now: () => new Date(nowMs),
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({}),
    sendUrgent: async (message) => void w.sent.push({ at: nowMs, message }),
    listMonitoredBlocks: async () => blocks,
    state: { starts, ...stores },
  });
  const at = (sec: number) => {
    nowMs = T0 + sec * 1000;
    return new Date(nowMs);
  };
  /** The timed jobs as production runs them, then the background writes. */
  const tick = async (sec: number) => {
    const late = await app.runLateStartCheck(at(sec));
    const urgent = await app.runUrgentJob(at(sec));
    await stores.tickets.flush();
    return { late, urgent };
  };
  const request = async (sec: number, method: "GET" | "POST", url: string, payload?: object) => {
    at(sec);
    const res = await app.inject({ method, url, headers: { "x-user-id": "u1" }, payload });
    await stores.tickets.flush();
    return res.json();
  };
  return {
    app,
    stores,
    tick,
    open: async (sec: number) => (await request(sec, "GET", "/tickets/open")).data.ticket,
    answer: (sec: number, ticketId: string) =>
      request(sec, "POST", "/reasons", { ticketId, kind: "urgent_task" }),
    tickets: () => app.monitorState.tickets.all(),
    count: (type: string) => events.filter((e) => e.type === type).length,
    stop: () => app.close(),
  };
}

type Process = Awaited<ReturnType<typeof boot>>;

interface Case {
  name: string;
  /** What the first process did with the late block before it stopped. */
  before: (p: Process) => Promise<unknown>;
  restartAt: number;
  /** Urgent sends over both processes, and the state of the ticket afterwards. */
  sends: number;
  state: string;
}

const reported = (p: Process) => p.tick(LATE);
const escalated = async (p: Process) => {
  await p.tick(LATE);
  await p.tick(LATE + CHAT);
};

const cases: Case[] = [
  {
    name: "urgent message sent, restart while the block runs",
    before: reported,
    restartAt: LATE + 1,
    sends: 1,
    state: "open",
  },
  {
    name: "already escalated to chat",
    before: escalated,
    restartAt: LATE + CHAT + 1,
    sends: 2,
    state: "escalated",
  },
  {
    name: "chat delay passes across the restart: one chat message",
    before: reported,
    restartAt: LATE + CHAT,
    sends: 2,
    state: "escalated",
  },
  {
    name: "silence deadline passes across the restart: expired, nothing sent again",
    before: reported,
    restartAt: LATE + SILENT,
    sends: 1,
    state: "expired",
  },
  {
    name: "ticket stored but its message not yet sent",
    before: async (p) => {
      await p.app.runLateStartCheck(new Date(T0 + LATE * 1000));
      await p.stores.tickets.flush();
    },
    restartAt: LATE + 1,
    sends: 1,
    state: "open",
  },
  {
    name: "reason already given",
    before: async (p) => {
      await reported(p);
      await p.answer(LATE + 1, (await p.open(LATE + 1)).id);
    },
    restartAt: LATE + SILENT,
    sends: 1,
    state: "answered",
  },
];

describe("reason tickets across a restart", () => {
  it("still sends a message the minimum gap held, past the silence limit", async () => {
    const w = world();
    const blocks = [block("b1"), block("b2")];
    const first = await boot(w, 0, blocks);
    await first.tick(LATE);
    expect(w.sent).toHaveLength(1);
    await first.stop();

    const later = LATE + Math.max(SILENT, SETTINGS["monitor.urgent_min_gap_minutes"].default * 60);
    const next = await boot(w, later, blocks);
    await next.tick(later);
    await next.tick(later + 1);
    expect(new Set(w.sent.map((s) => s.message.id)).size).toBe(2);
    expect(next.app.monitorState.urgent.all().every((m) => m.delivered)).toBe(true);
    await next.stop();
  });

  it.each(cases)("$name", async ({ before, restartAt, sends, state }) => {
    const w = world();
    const first = await boot(w, 0);
    await before(first);
    const id = first.tickets()[0]!.id;
    await first.stop();
    const next = await boot(w, restartAt);
    await next.tick(restartAt);
    await next.tick(restartAt + 1);
    expect(w.sent).toHaveLength(sends);
    expect(next.tickets()).toMatchObject([{ id, state, occurredAt: iso(0), createdAt: iso(LATE) }]);
    // The fault is neither lost nor raised again.
    expect([first.count("fault.detected"), next.count("fault.detected")]).toEqual([1, 0]);
  });

  it("keeps the deadline the user is shown", async () => {
    const w = world();
    const first = await boot(w, 0);
    await reported(first);
    const before = await first.open(LATE + 1);
    const next = await boot(w, LATE + 2);
    expect(await next.open(LATE + 2)).toEqual(before);
  });

  it("refuses a second answer after a restart", async () => {
    const w = world();
    const first = await boot(w, 0);
    await reported(first);
    const { id } = await first.open(LATE);
    await first.answer(LATE + 1, id);
    const next = await boot(w, LATE + 2);
    expect((await next.answer(LATE + 3, id)).error.code).toBe("ticket.not_open");
  });

  it("still counts the reasons given before a restart against the weekly quota", async () => {
    const w = world();
    const quota = SETTINGS["reason.quota_per_week"].default;
    const blocks = Array.from({ length: quota + 1 }, (_, i) => block(`b${i}`));
    const first = await boot(w, 0, blocks.slice(0, quota));
    await first.tick(LATE);
    for (const t of first.tickets()) await first.answer(LATE + 1, t.id);
    const next = await boot(w, LATE + 2, blocks);
    await next.tick(LATE + 2);
    const res = await next.answer(LATE + 3, (await next.open(LATE + 3)).id);
    expect(res.data.scoredAs).toBe("silence");
  });
});

describe("reason tickets while PostgreSQL is down", () => {
  it("judges no late start until the stored tickets are known", async () => {
    const w = world();
    const first = await boot(w, 0);
    await reported(first);
    w.state.dbDown = true;
    const next = await boot(w, LATE + 1);
    expect((await next.tick(LATE + 1)).late.failed).toEqual(["b1"]);
    w.state.dbDown = false;
    await next.stores.tickets.flush();
    await next.tick(LATE + 2);
    expect(w.sent).toHaveLength(1);
    expect(next.count("fault.detected")).toBe(0);
    expect(next.tickets()).toHaveLength(1);
  });

  it("does not send again for a ticket opened and sent during the outage", async () => {
    const w = world();
    const first = await boot(w, 0);
    w.state.dbDown = true;
    await reported(first);
    expect(w.rows.size).toBe(0);
    // The process dies; the database is still down when the next one starts.
    const next = await boot(w, LATE + 1);
    await next.tick(LATE + 1);
    w.state.dbDown = false;
    await next.stores.tickets.flush();
    await next.tick(LATE + 2);
    expect(w.sent).toHaveLength(1);
    expect(next.count("fault.detected")).toBe(0);
    expect(w.rows.size).toBe(1);
    expect(w.entries.size).toBe(0);
  });

  it("keeps an answer given during the outage", async () => {
    const w = world();
    const first = await boot(w, 0);
    await reported(first);
    w.state.dbDown = true;
    await first.answer(LATE + 1, (await first.open(LATE + 1)).id);
    w.state.dbDown = false;
    const next = await boot(w, LATE + 2);
    await next.tick(LATE + 2);
    expect(next.tickets()[0]?.state).toBe("answered");
    expect(w.rows.get("late_start-b1")?.ticket.state).toBe("answered");
    expect(w.sent).toHaveLength(1);
  });

  it("does not let a journal entry left behind undo a newer stored state", async () => {
    const w = world();
    const remove = w.journal.remove;
    w.journal.remove = async () => {
      throw new Error("journal down");
    };
    const first = await boot(w, 0);
    await reported(first);
    const stale = [...w.entries.values()];
    await first.answer(LATE + 1, (await first.open(LATE + 1)).id);
    w.journal.remove = remove;
    w.entries.clear();
    stale.forEach((entry, i) => w.entries.set(i + 1, entry));
    const next = await boot(w, LATE + 2);
    expect(next.tickets()[0]?.state).toBe("answered");
    expect(w.rows.get("late_start-b1")?.ticket.state).toBe("answered");
  });
});
