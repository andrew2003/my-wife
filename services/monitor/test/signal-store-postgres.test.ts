import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb } from "@my-wife/service-kit";
import { createDrizzleSignalBackend } from "../src/drizzle-signals";
import { migrate } from "../src/migrate";
import type { OpenSignal } from "../src/signals";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("open fault signals (PostgreSQL)", () => {
  const userId = `u-${Date.now()}`;
  let handle: ReturnType<typeof createDb>;

  beforeAll(async () => {
    handle = createDb(url!);
    await migrate(handle.db);
  });
  afterAll(async () => {
    await handle.db.execute(sql`DELETE FROM "monitor"."open_signal" WHERE "user_id" = ${userId}`);
    await handle.close();
  });

  const mine = async () =>
    (await createDrizzleSignalBackend(handle.db).load()).filter((s) => s.userId === userId);

  it("keeps a signal over a new connection, updates its end and deletes it", async () => {
    const signal: OpenSignal = {
      signalRef: `late_start-${userId}`,
      userId,
      sessionId: "b1",
      signal: "late_start",
      occurredAt: "2026-12-22T03:00:00.000Z",
      blockEndsAt: "2026-12-22T04:00:00.000Z",
    };
    const backend = createDrizzleSignalBackend(handle.db);
    await backend.save(signal);
    expect(await mine()).toEqual([signal]);
    const ended = { ...signal, endedAt: "2026-12-22T03:30:00.000Z" };
    await backend.save(ended);
    expect(await mine()).toEqual([ended]);
    await backend.delete(signal.signalRef);
    expect(await mine()).toEqual([]);
  });

  it("applies each migration once", async () => {
    expect(await migrate(handle.db)).toEqual([]);
  });
});
