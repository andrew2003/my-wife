import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { createApp, createDrizzleRoutineStores, migrate } from "../src/index";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("durable routines (PostgreSQL)", () => {
  const userId = `u-${Date.now()}`;
  const other = `${userId}-other`;

  /** One service process: a fresh pool and stores over the same database. */
  function start() {
    const handle = createDb(url!);
    const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "silent" }), {
      ...createDrizzleRoutineStores(handle.db),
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
    const ids = async (u = userId) =>
      (await call("GET", "/routines", undefined, u))
        .json()
        .data.routines.map((r: { id: string }) => r.id) as string[];
    const stop = async () => void (await app.close(), await handle.close());
    return { handle, call, ids, stop };
  }

  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    expect(await migrate(handle.db)).toEqual([]);
    await handle.close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    for (const table of ["routine_def", "routine_level_change"]) {
      await handle.db.execute(
        sql`DELETE FROM ${sql.raw(`"schedule"."${table}"`)} WHERE "user_id" IN (${userId}, ${other})`,
      );
    }
    await handle.close();
  });

  it("keeps routines, deletions and pending changes across restarts", async () => {
    const a = start();
    await a.ids();
    const own = (
      await a.call("POST", "/routines", { name: "Run", time: "07:00", level: "commit" })
    ).json().data.routine.id as string;
    await a.call("DELETE", "/routines/breakfast");
    await a.call("DELETE", `/routines/${own}`);
    await a.stop();

    const b = start();
    expect(await b.ids()).toEqual(["wake", "sleep", "lunch", "dinner", own]);
    expect((await b.call("DELETE", `/routines/level-changes/${own}`)).statusCode).toBe(200);
    expect(await b.ids(other)).toHaveLength(5);
    await b.stop();
  });

  it("isolates rows by user with row-level security", async () => {
    const a = start();
    await a.ids();
    const rows = await a.handle.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL ROLE schedule_app"));
      await tx.execute(sql`SELECT set_config('app.user_id', 'nobody', true)`);
      return tx.execute(sql.raw('SELECT 1 FROM "schedule"."routine_def"'));
    });
    expect(rows.rows).toHaveLength(0);
    await a.stop();
  });
});
