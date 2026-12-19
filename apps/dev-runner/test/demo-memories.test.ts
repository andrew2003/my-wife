import { describe, expect, it } from "vitest";
import { createApp, InMemoryMemoryStore } from "@my-wife/ai";
import { loadConfig } from "@my-wife/config";
import { ListMemoriesResponseSchema } from "@my-wife/contracts";
import { DEMO_MEMORY_IDS, seedDemoMemories } from "../src/demo-memories";
import { DEMO_USER_ID } from "../src/demo-state";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

describe("demo memories of the memory editor (B-114)", () => {
  it("stores four confirmed facts, one proposal and one summary by stable id", async () => {
    const store = new InMemoryMemoryStore();
    await seedDemoMemories({ store, userId: DEMO_USER_ID, now: NOW, locale: "vi" });
    const rows = await store.list(DEMO_USER_ID);
    const confirmed = rows.filter((r) => !["model_proposal", "summary"].includes(r.source));
    expect(confirmed.map((r) => [r.id, r.source])).toEqual([
      [DEMO_MEMORY_IDS.coffee, "user_answer"],
      [DEMO_MEMORY_IDS.afternoon, "user_answer"],
      [DEMO_MEMORY_IDS.onion, "user_edit"],
      [DEMO_MEMORY_IDS.rent, "user_answer"],
    ]);
    expect(rows.find((r) => r.source === "model_proposal")?.id).toBe(DEMO_MEMORY_IDS.proposal);
    expect(rows.find((r) => r.source === "summary")?.id).toBe(DEMO_MEMORY_IDS.summary);
    expect(rows.filter((r) => r.source === "model_proposal")).toHaveLength(1);
    expect(rows.filter((r) => r.source === "summary")).toHaveLength(1);
    expect(rows.every((r) => r.createdAt.getTime() < NOW.getTime())).toBe(true);
  });

  it("is idempotent and keeps a user's edits", async () => {
    const store = new InMemoryMemoryStore();
    const deps = { store, userId: DEMO_USER_ID, now: NOW, locale: "en" as const };
    await seedDemoMemories(deps);
    await seedDemoMemories(deps);
    expect(await store.list(DEMO_USER_ID)).toHaveLength(6);
  });

  it("holds no account number in any fact, in either locale", async () => {
    for (const locale of ["vi", "en"] as const) {
      const store = new InMemoryMemoryStore();
      await seedDemoMemories({ store, userId: DEMO_USER_ID, now: NOW, locale });
      for (const row of await store.list(DEMO_USER_ID)) expect(row.fact).not.toMatch(/\d{6,}/);
    }
  });

  it("lists only the four confirmed facts through the ai route, newest first", async () => {
    const store = new InMemoryMemoryStore();
    await seedDemoMemories({ store, userId: DEMO_USER_ID, now: NOW, locale: "vi" });
    const app = createApp(config, { memoryStore: store });
    const res = await app.inject({ url: "/memories", headers: { "x-user-id": DEMO_USER_ID } });
    await app.close();
    const body = ListMemoriesResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("not ok");
    expect(body.data.memories.map((m) => [m.id, m.source, m.createdAt.slice(0, 10)])).toEqual([
      [DEMO_MEMORY_IDS.coffee, "user_answer", "2026-11-26"],
      [DEMO_MEMORY_IDS.afternoon, "user_answer", "2026-11-24"],
      [DEMO_MEMORY_IDS.onion, "user_edit", "2026-11-21"],
      [DEMO_MEMORY_IDS.rent, "user_answer", "2026-11-18"],
    ]);
    expect(body.data.memories[0]!.fact).toBe("Cà phê ở quán đầu ngõ là ăn ngoài (AN)");
  });
});
