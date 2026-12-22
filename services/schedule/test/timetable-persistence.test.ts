import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import {
  createPersistentTimetableRows,
  type TimetableBackend,
  type TimetableState,
} from "../src/timetable-persistence";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
// 2026-11-25 is a Wednesday; next week starts 2026-11-30 (local).
const NOW = "2026-11-25T03:00:00.000Z";
const NEXT_WEEK = "2026-11-30T03:00:00.000Z";
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];

/** Durable rows that outlive the app; JSON round trips stand in for the database. */
function fakeBackend() {
  type User = { rows: Map<string, string>; removed: Map<string, string>; off: Set<string> };
  const users = new Map<string, User>();
  const of = (u: string): User =>
    users.get(u) ?? { rows: new Map(), removed: new Map(), off: new Set() };
  const state = { fail: false };
  const backend: TimetableBackend = {
    load: async (userId): Promise<TimetableState> => ({
      rows: [...of(userId).rows.values()].map((v) => JSON.parse(v)),
      removed: [...of(userId).removed.values()].map((v) => JSON.parse(v)),
      daysOff: [...of(userId).off],
    }),
    save: async (userId, writes) => {
      if (state.fail) {
        state.fail = false;
        throw new Error(`Failed query: insert into x params: ${userId},${JSON.stringify(writes)}`);
      }
      const next: User = {
        rows: new Map(of(userId).rows),
        removed: new Map(of(userId).removed),
        off: new Set(of(userId).off),
      };
      for (const w of writes) {
        if (w.type === "saveRow") next.rows.set(w.entry.row.id, JSON.stringify(w.entry));
        else if (w.type === "deleteRow") next.rows.delete(w.id);
        else if (w.type === "saveRemoved")
          next.removed.set(w.entry.row.id, JSON.stringify(w.entry));
        else if (w.type === "addDayOff") next.off.add(w.date);
        else next.off.delete(w.date);
      }
      users.set(userId, next);
    },
  };
  return { backend, state };
}

/** One service process over the given durable rows. */
function start(backend: TimetableBackend, nowIso = NOW) {
  const app = createApp(config, {
    ...createPersistentTimetableRows(backend),
    readSettings: async () => ({}),
    now: () => new Date(nowIso),
  });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: object, u = "u1") =>
    app.inject({
      method,
      url,
      headers: { "x-user-id": u },
      ...(body ? { payload: body } : {}),
    });
  const data = async (url: string, u = "u1") => (await call("GET", url, undefined, u)).json().data;
  const rows = async (u = "u1") => (await data("/timetable-rows", u)).rows as any[];
  const daysOff = async (u = "u1") => (await data("/days-off", u)).dates as string[];
  const create = async (name: string, start: string, end: string, extra = {}, u = "u1") => {
    const body = { name, start, end, type: "task", monitored: false, repeatDays: WEEKDAYS };
    const res = await call("POST", "/timetable-rows", { ...body, ...extra }, u);
    expect(res.statusCode).toBe(201);
    return res.json().data.row.id as string;
  };
  return { app, call, data, rows, daysOff, create };
}

const onboarding = (userId: string): EventEnvelope => ({
  id: "01J00000000000000000000000",
  type: "onboarding.step_completed",
  schemaVersion: 1,
  userId,
  occurredAt: NOW,
  payload: { step: "qa_templates", skipped: true },
});

describe("timetable rows and days off survive a restart", () => {
  it("returns them unchanged", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    await a.create("Deep work", "08:00", "10:00", { monitored: true, displayType: "study" });
    await a.create("Lunch", "12:00", "13:00", { type: "routine_block" });
    await a.call("POST", "/days-off", { date: "2026-11-27" });
    await a.call("POST", "/days-off", { date: "2026-11-26" });
    const rows = await a.rows();
    const day = await a.data("/timetable-rows/day/2026-11-25");
    await a.app.close();

    const b = start(backend);
    // No read of the list first: the day view and the range must load the user themselves.
    expect(await b.data("/timetable-rows/day/2026-11-25")).toEqual(day);
    const range = await b.data("/timetable-rows/days?from=2026-11-25&to=2026-11-26");
    expect(range.days.map((d: any) => d.dayOff)).toEqual([false, true]);
    expect(await b.rows()).toEqual(rows);
    expect(await b.daysOff()).toEqual(["2026-11-26", "2026-11-27"]);
  });

  it("keeps edits, locks, pending changes, deletions and removed days off", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    const monitored = await a.create("Work", "08:00", "10:00", { monitored: true });
    const plain = await a.create("Read", "14:00", "15:00");
    await a.call("POST", "/days-off", { date: "2026-11-27" });
    await a.call("DELETE", "/days-off/2026-11-27");
    await a.call("POST", `/timetable-rows/${plain}/open`);
    await a.call("DELETE", `/timetable-rows/${plain}`);
    await a.call("POST", `/timetable-rows/${monitored}/open`);
    await a.app.close();

    const b = start(backend);
    expect(await b.rows()).toMatchObject([{ id: monitored, locked: false }]);
    expect(await b.daysOff()).toEqual([]);
    expect((await b.call("DELETE", `/timetable-rows/${monitored}`)).statusCode).toBe(200);
    await b.app.close();

    const c = start(backend);
    expect(await c.rows()).toMatchObject([{ pendingChange: { removal: true } }]);
    await c.app.close();

    const d = start(backend, NEXT_WEEK);
    expect(await d.rows()).toEqual([]);
    await d.app.close();
    // The removed row is still on the days before its removal.
    const e = start(backend, NEXT_WEEK);
    const before = await e.data("/timetable-rows/day/2026-11-27");
    expect(before.blocks.map((x: any) => x.name)).toEqual(["Work"]);
  });

  it("does not seed the template again after a restart, even when every row was deleted", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    await a.app.onOnboardingStepCompleted(onboarding("u1"));
    const seeded = await a.rows();
    expect(seeded.length).toBeGreaterThan(0);
    await a.app.close();

    const b = start(backend);
    await b.app.onOnboardingStepCompleted(onboarding("u1"));
    expect(await b.rows()).toEqual(seeded);
    for (const r of seeded) {
      await b.call("POST", `/timetable-rows/${r.id}/open`);
      await b.call("DELETE", `/timetable-rows/${r.id}`);
    }
    const left = await b.rows();
    await b.app.close();

    const c = start(backend);
    await c.app.onOnboardingStepCompleted(onboarding("u1"));
    expect(await c.rows()).toEqual(left);
  });

  it("shows each user only their own rows and days off", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    const mine = await a.create("Mine", "08:00", "09:00");
    const theirs = await a.create("Theirs", "08:00", "09:00", {}, "u2");
    await a.call("POST", "/days-off", { date: "2026-11-26" });
    await a.app.close();

    const b = start(backend);
    expect((await b.rows()).map((r) => r.id)).toEqual([mine]);
    expect((await b.rows("u2")).map((r) => r.id)).toEqual([theirs]);
    expect(await b.daysOff("u2")).toEqual([]);
    expect((await b.call("POST", `/timetable-rows/${mine}/open`, undefined, "u2")).statusCode).toBe(
      404,
    );
  });
});

describe("a failed timetable write", () => {
  it("is reported, leaves nothing unsaved and can be retried", async () => {
    const { backend, state } = fakeBackend();
    const a = start(backend);
    const id = await a.create("Work", "08:00", "10:00");
    await a.call("POST", `/timetable-rows/${id}/open`);
    const before = await a.rows();
    state.fail = true;
    const res = await a.call("DELETE", `/timetable-rows/${id}`);
    expect(res.statusCode).toBe(500);
    expect(res.body).toContain("schedule.timetable_save_failed");
    expect(res.body).not.toMatch(/params|insert into|u1/);
    expect(await a.rows()).toEqual(before);
    expect((await a.call("DELETE", `/timetable-rows/${id}`)).statusCode).toBe(200);
    expect(await start(backend).rows()).toEqual([]);
  });
});
