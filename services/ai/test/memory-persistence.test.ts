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

  it("ranks summaries by vector distance and drops vectors with their memory", async () => {
    const first = await openKeyStore(url!);
    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    const add = (userId: string, fact: string) =>
      first.memories.add({ userId, fact, source: "summary", createdAt });
    const far = await add("v1", "far");
    const near = await add("v1", "near");
    const theirs = await add("v2", "theirs");
    await first.memories.saveEmbeddings("v1", "test/m", [
      { memoryId: far.id, vector: [0, 1] },
      { memoryId: near.id, vector: [1, 0] },
    ]);
    await first.memories.saveEmbeddings("v2", "test/m", [{ memoryId: theirs.id, vector: [1, 0] }]);
    // Saving a vector twice keeps the first one.
    await first.memories.saveEmbeddings("v1", "test/m", [{ memoryId: far.id, vector: [1, 0] }]);
    await first.close();

    const second = await openKeyStore(url!);
    expect(await second.memories.nearest("v1", "test/m", [0.9, 0.1])).toEqual([near.id, far.id]);
    expect(await second.memories.nearest("v1", "other/m", [1, 0, 0])).toEqual([]);
    expect(await second.memories.embedded("v1", "test/m")).toEqual(new Set([far.id, near.id]));
    await second.memories.remove("v1", near.id);
    expect(await second.memories.embedded("v1", "test/m")).toEqual(new Set([far.id]));
    await second.close();
  });
});
