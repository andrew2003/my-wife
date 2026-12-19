import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import {
  createPersistentRoutineStores,
  type RoutineBackend,
  type RoutineRows,
} from "../src/routine-persistence";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const H2 = { "x-user-id": "u2" };
// 2026-11-25 is a Wednesday; next week starts 2026-11-30 (local).
const NOW = "2026-11-25T03:00:00.000Z";
const NEXT_WEEK = "2026-11-29T17:00:00.000Z";

/** Durable rows that outlive the app; JSON round trips stand in for the database. */
function fakeBackend() {
  const users = new Map<string, { defs: Map<string, string>; changes: Map<string, string> }>();
  const of = (u: string) => {
    let rows = users.get(u);
    if (!rows) users.set(u, (rows = { defs: new Map(), changes: new Map() }));
    return rows;
  };
  const state = { failWrites: false };
  const write = async (op: () => void) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (state.failWrites) throw new Error("database_down");
    op();
  };
  const backend: RoutineBackend = {
    load: async (userId): Promise<RoutineRows> => ({
      defs: [...of(userId).defs.values()].map((v) => JSON.parse(v)),
      changes: [...of(userId).changes.values()].map((v) => JSON.parse(v)),
    }),
    saveDef: (d) => write(() => void of(d.userId).defs.set(d.id, JSON.stringify(d))),
    deleteDef: (u, id) => write(() => void of(u).defs.delete(id)),
    saveChange: (c) => write(() => void of(c.userId).changes.set(c.routineId, JSON.stringify(c))),
    deleteChange: (u, id) => write(() => void of(u).changes.delete(id)),
  };
  return { backend, state };
}

/** One service process over the given durable rows. */
function start(backend: RoutineBackend, nowIso = NOW) {
  const app = createApp(config, {
    ...createPersistentRoutineStores(backend),
    readSettings: async () => ({}),
    now: () => new Date(nowIso),
  });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: object, h = H) =>
    app.inject({ method, url, headers: h, ...(body ? { payload: body } : {}) });
  const list = async (h = H) =>
    (await call("GET", "/routines", undefined, h)).json().data.routines as Array<
      Record<string, any>
    >;
  const create = async (name: string, level = "remind") =>
    (await call("POST", "/routines", { name, time: "07:15", level })).json().data.routine
      .id as string;
  return { app, call, list, create };
}

describe("routines survive a restart", () => {
  it("keeps user routines and edits, in the same order", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    await a.list();
    const first = await a.create("Stretch");
    const second = await a.create("Read", "track");
    await a.call("PUT", `/routines/${first}`, {
      name: "Yoga",
      time: "07:30",
      leadMinutes: 10,
      commit: { graceMinutes: 5, faultWeight: 3 },
    });
    await a.call("PUT", "/routines/lunch", { time: "12:15" });
    const before = await a.list();
    await a.app.close();

    const b = start(backend);
    const after = await b.list();
    expect(after).toEqual(before);
    expect(after.map((r) => r.id).slice(-2)).toEqual([first, second]);
    expect(after.find((r) => r.id === first)).toMatchObject({ name: "Yoga", time: "07:30" });
    expect(await b.list(H2)).toHaveLength(5);
  });

  it("does not bring back deleted starters or deleted own routines", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    await a.list();
    const own = await a.create("Stretch");
    for (const id of ["breakfast", "wake", own]) {
      expect((await a.call("DELETE", `/routines/${id}`)).statusCode).toBe(200);
    }
    await a.app.close();

    const b = start(backend);
    expect((await b.list()).map((r) => r.id)).toEqual(["sleep", "lunch", "dinner"]);
    expect((await b.call("PUT", "/routines/wake", { time: "05:00" })).statusCode).toBe(404);
  });

  it("does not seed again once every routine was deleted", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    for (const r of await a.list()) await a.call("DELETE", `/routines/${r.id}`);
    await a.app.close();
    expect(await start(backend).list()).toEqual([]);
  });

  it("keeps a pending deletion, which can still be cancelled or take effect", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    await a.list();
    const gone = await a.create("Run", "commit");
    const kept = await a.create("Read", "commit");
    await a.call("DELETE", `/routines/${gone}`);
    await a.call("DELETE", `/routines/${kept}`);
    await a.app.close();

    const b = start(backend);
    expect((await b.list()).find((r) => r.id === gone)).toMatchObject({
      level: "commit",
      pendingChange: { to: "off", effectiveFrom: NEXT_WEEK },
    });
    expect((await b.call("DELETE", `/routines/level-changes/${kept}`)).statusCode).toBe(200);
    await b.app.close();

    const c = start(backend, NEXT_WEEK);
    const ids = (await c.list()).map((r) => r.id);
    expect(ids).not.toContain(gone);
    expect(ids).toContain(kept);
  });

  it("keeps a chosen level of an own routine when no read came first", async () => {
    const { backend } = fakeBackend();
    const a = start(backend);
    const id = await a.create("Run", "remind");
    await a.app.close();

    const b = start(backend);
    const res = await b.call("POST", "/routines/level-changes", {
      routineId: id,
      from: "remind",
      to: "track",
    });
    expect(res.statusCode).toBe(200);
    await b.app.close();
    expect((await start(backend).list()).find((r) => r.id === id)?.level).toBe("track");
  });
});

describe("a failed write", () => {
  it("is reported and leaves no unsaved state behind", async () => {
    const { backend, state } = fakeBackend();
    const a = start(backend);
    await a.list();
    state.failWrites = true;
    const res = await a.call("DELETE", "/routines/breakfast");
    expect(res.statusCode).toBe(500);
    state.failWrites = false;
    expect((await a.list()).map((r) => r.id)).toContain("breakfast");
    expect((await a.call("DELETE", "/routines/breakfast")).statusCode).toBe(200);
    expect((await start(backend).list()).map((r) => r.id)).not.toContain("breakfast");
  });
});
