import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb } from "@my-wife/service-kit";
import { createDrizzleStartBackend } from "../src/drizzle-starts";
import { migrate } from "../src/migrate";
import type { SessionStart } from "../src/session-starts";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("session starts (PostgreSQL)", () => {
  const userId = `u-${Date.now()}`;
  let handle: ReturnType<typeof createDb>;

  beforeAll(async () => {
    handle = createDb(url!);
    await migrate(handle.db);
  });
  afterAll(async () => {
    await handle.db.execute(sql`DELETE FROM "monitor"."session_start" WHERE "user_id" = ${userId}`);
    await handle.close();
  });

  const mine = async () =>
    (await createDrizzleStartBackend(handle.db).load()).filter((s) => s.userId === userId);

  it("keeps a session over a new connection, updates it and deletes it", async () => {
    const opened: SessionStart = { sessionId: `s-${userId}`, userId };
    const backend = createDrizzleStartBackend(handle.db);
    await backend.save(opened);
    expect(await mine()).toEqual([opened]);
    const over = {
      ...opened,
      startedAt: "2026-12-23T03:00:00.000Z",
      endedAt: "2026-12-23T03:30:00.000Z",
      heartbeats: true,
      lostAt: "2026-12-23T03:10:00.000Z",
      lastSignAt: "2026-12-23T03:20:00.000Z",
    };
    await backend.save(over);
    expect(await mine()).toEqual([over]);
    await backend.delete(opened.sessionId);
    expect(await mine()).toEqual([]);
  });
});
