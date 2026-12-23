import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { createMemoryRoutineStore } from "../src/routines";
import { createPersistentFactStores, type Fact, type FactBackend } from "../src/fact-persistence";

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

describe("durable facts over a backend", () => {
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
