import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb } from "@my-wife/service-kit";
import type { StoredBreak } from "../src/break-store";
import { createDrizzleBreakBackend } from "../src/drizzle-breaks";
import { migrate } from "../src/migrate";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("pauses (PostgreSQL)", () => {
  const userId = `u-${Date.now()}`;
  let handle: ReturnType<typeof createDb>;

  beforeAll(async () => {
    handle = createDb(url!);
    await migrate(handle.db);
  });
  afterAll(async () => {
    await handle.db.execute(
      sql`DELETE FROM "monitor"."monitoring_break" WHERE "user_id" = ${userId}`,
    );
    await handle.close();
  });

  const mine = async () =>
    (await createDrizzleBreakBackend(handle.db).load()).filter((r) => r.pause.userId === userId);

  it("keeps a pause, updates it and deletes it", async () => {
    const opened: StoredBreak = {
      rev: 1,
      pause: {
        id: `schedule-${userId}`,
        userId,
        sessionId: "s1",
        kind: "schedule",
        startedAt: "2026-12-24T02:00:00.000Z",
        allowedUntil: "2026-12-24T02:15:00.000Z",
        endedAt: null,
      },
    };
    const backend = createDrizzleBreakBackend(handle.db);
    await backend.save(opened);
    expect(await mine()).toEqual([opened]);
    const ended = { rev: 2, pause: { ...opened.pause, endedAt: "2026-12-24T02:05:00.000Z" } };
    await backend.save(ended);
    expect(await mine()).toEqual([ended]);
    await backend.delete(opened.pause.id);
    expect(await mine()).toEqual([]);
  });
});
