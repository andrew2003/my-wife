import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@my-wife/service-kit";
import { openKeyStore } from "../src/keys";

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("memory store (PostgreSQL)", () => {
  const clear = async () => {
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM ai.memory"));
    await handle.close();
  };
  beforeAll(async () => {
    await (await openKeyStore(url!)).close();
    await clear();
  });
  afterAll(clear);

  it("keeps, edits and deletes memories across a restart, per user", async () => {
    const first = await openKeyStore(url!);
    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    const row = await first.memories.add({
      userId: "m1",
      fact: "likes tea",
      source: "user_answer",
      createdAt,
    });
    await first.memories.add({
      userId: "m2",
      fact: "other user",
      source: "user_answer",
      createdAt,
    });
    await first.close();

    const second = await openKeyStore(url!);
    expect((await second.memories.list("m1")).map((m) => m.fact)).toEqual(["likes tea"]);
    expect(
      await second.memories.update("m2", row.id, { fact: "x", source: "user_edit" }),
    ).toBeNull();
    const edited = await second.memories.update("m1", row.id, {
      fact: "likes green tea",
      source: "user_edit",
    });
    expect(edited).toEqual({
      id: row.id,
      userId: "m1",
      fact: "likes green tea",
      source: "user_edit",
      createdAt,
    });
    expect(await second.memories.remove("m2", row.id)).toBe(false);
    expect(await second.memories.remove("m1", row.id)).toBe(true);
    expect(await second.memories.list("m1")).toEqual([]);
    await second.close();
  });
});
