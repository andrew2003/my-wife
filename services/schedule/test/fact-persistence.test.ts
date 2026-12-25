import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createMemoryRoutineDefStore } from "../src/routine-defs";
import { createApp } from "../src/app";
import { createMemoryRoutineStore } from "../src/routines";
import { createPersistentFactStores, type Fact, type FactBackend } from "../src/fact-persistence";
import { nightsOn } from "../src/sleep";

function fakeBackend() {
  const rows = new Map<string, Fact>();
  const saves: Fact[][] = [];
  const failing = { load: false, save: false };
  const backend: FactBackend = {
    load: async (userId) => {
      if (failing.load) throw new Error("select * with secrets");
      return [...rows].filter(([k]) => k.startsWith(`${userId}/`)).map(([, f]) => f);
    },
    save: async (userId, facts) => {
      if (failing.save) throw new Error("insert with secrets");
      saves.push([...facts]);
      for (const f of facts) rows.set(`${userId}/${f.kind}/${f.key}`, structuredClone(f));
    },
  };
  return { backend, rows, saves, failing };
}

function service(backend: FactBackend) {
  const stores = createPersistentFactStores(backend);
  const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
    ...stores,
    routineStore: { ...createMemoryRoutineStore(), ...stores.routineFacts },
    now: () => new Date("2026-12-21T05:30:00Z"),
  });
  const checkIn = () =>
    app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: { "x-user-id": "u1" },
      payload: { routineId: "lunch" },
    });
  return { app, stores, checkIn };
}

/** A process over the shared rows, with a week so the jobs visit the user. */
async function restarted(backend: FactBackend) {
  const stores = createPersistentFactStores(backend);
  const events: EventEnvelope[] = [];
  const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
    ...stores,
    routineStore: { ...createMemoryRoutineStore(), ...stores.routineFacts },
    routineDefStore: createMemoryRoutineDefStore(),
    now: () => new Date("2026-12-21T05:00:00Z"),
    publish: (e: EventEnvelope) => void events.push(e),
  });
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const headers = { "x-user-id": "u1" };
    const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json().data;
  };
  await call("POST", "/weeks", { firstDay: "2026-12-21" });
  const sent = (type: string) => events.filter((e) => e.type === type).length;
  const jobs = async () => {
    await app.runRoutineJob(new Date("2026-12-21T05:00:00Z"));
    await app.runTaperingReview(new Date("2026-12-21T05:00:00Z"));
  };
  return { call, jobs, sent };
}

describe("durable facts over a backend", () => {
  it("keeps marks, reminders and habit days across a restart", async () => {
    const db = fakeBackend();
    const a = await restarted(db.backend);
    for (let day = 1; day <= 20; day++) {
      const date = `2026-12-${String(day).padStart(2, "0")}`;
      const habit = { routineId: "lunch", date, regular: true };
      await a.call("POST", "/routines/habit-days", habit);
    }
    // Lunch is at `track` by default, so the job asks for its check-in.
    await a.call("POST", "/jobs/routines", {});
    expect(a.sent("ask.routine_checkin")).toBe(1);
    await a.call("POST", "/routines/checkins", { routineId: "lunch" });
    await a.call("GET", "/routines");
    const lunch = async (p: typeof a) =>
      (await p.call("GET", "/routines")).routines.find((r: { id: string }) => r.id === "lunch");
    const before = await lunch(a);

    // The proposal of the second process rests on habit days recorded by the first.
    const b = await restarted(db.backend);
    expect((await lunch(b)).week).toEqual(before.week);
    expect((await lunch(b)).streak).toBe(before.streak);
    await b.jobs();
    expect(b.sent("routine.reminder_due")).toBe(0);
    expect(b.sent("ask.routine_checkin")).toBe(1);

    const c = await restarted(db.backend);
    await c.jobs();
    expect(c.sent("ask.routine_checkin")).toBe(0);
  });

  it("keeps the first sight of a user across a restart", async () => {
    const db = fakeBackend();
    const a = await restarted(db.backend);
    await a.call("GET", "/timetable-rows/day/2026-12-21");
    const seen = () => [...db.rows].filter(([k]) => k.startsWith("u1/first_seen/"));
    expect(seen().map(([, f]) => f.data)).toEqual([{ at: "2026-12-21T05:00:00.000Z" }]);
    const { app } = service(db.backend); // Half an hour later.
    const url = "/timetable-rows/day/2026-12-21";
    await app.inject({ method: "GET", url, headers: { "x-user-id": "u1" } });
    expect(seen().map(([, f]) => f.data)).toEqual([{ at: "2026-12-21T05:00:00.000Z" }]);
  });

  it.each([
    ["reminder", "routine-missed-u1-lunch-2026-12-19", "2026-12-18T17:00:00.000Z"],
    ["wake_ask", "2026-12-20", "2026-12-19T17:00:00.000Z"],
    ["reminder", "routine-reminder-u1-lunch-2026-12-19", "2026-12-21T05:00:00.000Z"],
  ] as const)("dates the first sight from a stored %s %s", async (kind, key, at) => {
    const db = fakeBackend();
    db.rows.set(`u1/${kind}/${key}`, { kind, key, data: {} });
    const a = await restarted(db.backend);
    await a.call("GET", "/timetable-rows/day/2026-12-21");
    expect(db.rows.get("u1/first_seen/")?.data).toEqual({ at });
  });

  it("answers an error without the query when a check-in cannot be saved, and saves it later", async () => {
    const db = fakeBackend();
    const { checkIn } = service(db.backend);
    db.failing.save = true;
    const failed = await checkIn();
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain("secrets");
    db.failing.save = false;
    expect((await checkIn()).statusCode).toBe(200);
    expect([...db.rows.keys()].filter((k) => k.startsWith("u1/checkin/"))).toHaveLength(1);
  });

  it("answers an error when the facts cannot be read, and reads them again", async () => {
    const db = fakeBackend();
    const { checkIn } = service(db.backend);
    db.failing.load = true;
    const failed = await checkIn();
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain("secrets");
    db.failing.load = false;
    expect((await checkIn()).json().data).toEqual({ recorded: true });
  });

  it("keeps both nights of one date apart over a restart (#1735)", async () => {
    const db = fakeBackend();
    const first = service(db.backend).stores;
    await first.factPersistence.load("u1");
    const night = (bedtimeAt: string) => ({
      userId: "u1",
      nightDate: "2026-12-21",
      state: "sleeping" as const,
      bedtimeAt,
      remindedAt: null,
    });
    first.sleepStore.put(night("2026-12-20T17:30:00.000Z"));
    first.sleepStore.put({ ...night("2026-12-21T15:00:00.000Z"), second: true });
    await first.factPersistence.flush("u1");
    const second = service(db.backend).stores;
    await second.factPersistence.load("u1");
    expect(nightsOn(second.sleepStore, "u1", "2026-12-21").map((n) => n.bedtimeAt)).toEqual([
      "2026-12-20T17:30:00.000Z",
      "2026-12-21T15:00:00.000Z",
    ]);
  });

  it("does not write an unchanged fact again, and writes one tick in one transaction", async () => {
    const db = fakeBackend();
    const { stores } = service(db.backend);
    const { factPersistence, routineFacts, habitStore } = stores;
    await factPersistence.load("u1");
    routineFacts.markReminded("u1", "a");
    habitStore.markProposed("u1", "p");
    await factPersistence.flush("u1");
    routineFacts.markReminded("u1", "a");
    await factPersistence.flush("u1");
    expect(db.saves.map((s) => s.map((f) => f.kind))).toEqual([["reminder", "habit_proposal"]]);
  });
});

it("takes a late-night reason tapped after a restart", async () => {
  const db = fakeBackend();
  const night = () => {
    const stores = createPersistentFactStores(db.backend);
    const events: EventEnvelope[] = [];
    const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
      ...stores,
      now: () => new Date("2026-12-21T16:10:00Z"), // 23:10, after the default bedtime
      publish: (e: EventEnvelope) => void events.push(e),
    });
    return { app, stores, events };
  };
  const headers = { "x-user-id": "u1" };
  const before = night();
  await before.app.inject({
    method: "POST",
    url: "/weeks",
    headers,
    payload: { firstDay: "2026-12-21" },
  });
  await before.app.inject({ method: "POST", url: "/sleep/activity", headers, payload: {} });
  const asked = before.events.find((e) => e.type === "ask.routine_checkin")!;
  await before.stores.factPersistence.flushAll();

  const after = night();
  await after.app.ready();
  await after.app.onReplyReceived({
    id: "reply-late",
    type: "notify.reply_received",
    occurredAt: "2026-12-21T23:30:00Z",
    userId: "u1",
    schemaVersion: 1,
    payload: {
      questionId: (asked.payload as { questionId: string }).questionId,
      sourceService: "schedule",
      kind: "routine_checkin",
      value: "cannot_sleep",
      answeredAt: "2026-12-21T23:30:00Z",
      via: "chat",
    },
  } as EventEnvelope);

  expect(nightsOn(after.stores.sleepStore, "u1", "2026-12-21")[0]?.lateNightReason).toBe(
    "cannot_sleep",
  );
  expect(db.rows.get("u1/sleep_night/2026-12-21")?.data).toMatchObject({
    lateNightReason: "cannot_sleep",
  });
});
