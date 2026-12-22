import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { createApp, createDrizzleTimetableRows, migrate } from "../src/index";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("durable timetable (PostgreSQL)", () => {
  const userId = `u-tt-${Date.now()}`;
  const other = `${userId}-other`;

  /** One service process: a fresh pool and stores over the same database. */
  function start() {
    const handle = createDb(url!);
    const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
      ...createDrizzleTimetableRows(handle.db),
      readSettings: async () => ({}),
      now: () => new Date("2026-11-25T03:00:00.000Z"),
    });
    const call = (method: "GET" | "POST" | "DELETE", path: string, body?: object, u = userId) =>
      app.inject({
        method,
        url: path,
        headers: { "x-user-id": u },
        ...(body ? { payload: body } : {}),
      });
    const rows = async (u = userId) =>
      (await call("GET", "/timetable-rows", undefined, u)).json().data.rows as { id: string }[];
    const daysOff = async (u = userId) =>
      (await call("GET", "/days-off", undefined, u)).json().data.dates as string[];
    const stop = async () => void (await app.close(), await handle.close());
    return { handle, call, rows, daysOff, stop };
  }
  const row = (name: string, startAt: string, endAt: string) => ({
    name,
    start: startAt,
    end: endAt,
    type: "task",
    monitored: false,
    repeatDays: ["monday", "wednesday"],
  });

  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    expect(await migrate(handle.db)).toEqual([]);
    await handle.close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    for (const table of ["timetable_row", "timetable_removed_row", "timetable_day_off"]) {
      await handle.db.execute(
        sql`DELETE FROM ${sql.raw(`"schedule"."${table}"`)} WHERE "user_id" IN (${userId}, ${other})`,
      );
    }
    await handle.close();
  });

  it("keeps rows, deletions and days off across restarts, per user", async () => {
    const a = start();
    for (const [name, from, to] of [
      ["B", "10:00", "11:00"],
      ["A", "08:00", "09:00"],
      ["C", "12:00", "13:00"],
    ] as const) {
      expect((await a.call("POST", "/timetable-rows", row(name, from, to))).statusCode).toBe(201);
    }
    await a.call("POST", "/timetable-rows", row("Other", "08:00", "09:00"), other);
    const [first] = await a.rows();
    await a.call("POST", `/timetable-rows/${first!.id}/open`);
    await a.call("DELETE", `/timetable-rows/${first!.id}`);
    await a.call("POST", "/days-off", { date: "2026-11-26" });
    await a.call("POST", "/days-off", { date: "2026-11-27" });
    await a.call("DELETE", "/days-off/2026-11-27");
    const before = await a.rows();
    await a.stop();

    const b = start();
    expect(await b.rows()).toEqual(before);
    expect(before).toHaveLength(2);
    expect(await b.daysOff()).toEqual(["2026-11-26"]);
    expect(await b.rows(other)).toMatchObject([{ name: "Other" }]);
    expect(await b.daysOff(other)).toEqual([]);
    await b.stop();
  });

  it("isolates rows by user with row-level security", async () => {
    const a = start();
    for (const table of ["timetable_row", "timetable_removed_row", "timetable_day_off"]) {
      const res = await a.handle.db.transaction(async (tx) => {
        await tx.execute(sql.raw("SET LOCAL ROLE schedule_app"));
        await tx.execute(sql`SELECT set_config('app.user_id', 'nobody', true)`);
        return tx.execute(sql.raw(`SELECT 1 FROM "schedule"."${table}"`));
      });
      expect(res.rows).toHaveLength(0);
    }
    await a.stop();
  });
});
