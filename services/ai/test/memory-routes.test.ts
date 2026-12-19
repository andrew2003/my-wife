import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ApiErrorSchema,
  DeleteMemoryResponseSchema,
  ListMemoriesResponseSchema,
  UpdateMemoryResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { FakeLlmProvider } from "../src/llm";
import { InMemoryMemoryStore } from "../src/memory";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const MAX = 40;

async function setup() {
  const events: { name: string; payload: unknown }[] = [];
  const memoryStore = new InMemoryMemoryStore();
  const app = await createApp(config, {
    provider: new FakeLlmProvider(),
    memoryStore,
    readSettings: async () => ({}),
    memoryLimits: { maxFactLength: MAX, maxPerTurn: 3 },
    publish: async (e) => {
      events.push(e);
    },
  });
  const call = (method: "GET" | "PUT" | "DELETE", url: string, payload?: object, user = "u1") =>
    app.inject({ method, url, headers: { "x-user-id": user }, ...(payload ? { payload } : {}) });
  const add = (fact: string, source: "user_answer" | "model_proposal" | "summary", day: number) =>
    memoryStore.add({
      userId: "u1",
      fact,
      source,
      createdAt: new Date(Date.UTC(2026, 11, day)),
    });
  return { app, call, add, events, memoryStore };
}

describe("GET /memories", () => {
  it("lists only confirmed facts, newest first, with the fact length limit", async () => {
    const { call, add } = await setup();
    await add("old fact", "user_answer", 1);
    await add("pending proposal", "model_proposal", 2);
    await add("a summary", "summary", 3);
    await add("new fact", "user_answer", 4);
    const res = await call("GET", "/memories");
    const body = ListMemoriesResponseSchema.parse(res.json());
    expect(body).toMatchObject({ ok: true });
    if (!body.ok) return;
    expect(body.data.memories.map((m) => m.fact)).toEqual(["new fact", "old fact"]);
    expect(body.data.limits.maxFactLength).toBe(MAX);
    expect((await call("GET", "/memories", undefined, "u2")).json().data.memories).toEqual([]);
  });
});

describe("PUT /memories/:id", () => {
  it("edits a fact, sets source user_edit, keeps createdAt and announces memory.updated", async () => {
    const { call, add, events } = await setup();
    const row = await add("likes tea", "user_answer", 1);
    const res = await call("PUT", `/memories/${row.id}`, { fact: "  likes green tea  " });
    expect(res.statusCode).toBe(200);
    const body = UpdateMemoryResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.memory).toEqual({
      id: row.id,
      fact: "likes green tea",
      source: "user_edit",
      createdAt: row.createdAt.toISOString(),
    });
    const listed = (await call("GET", "/memories")).json().data.memories;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ fact: "likes green tea", source: "user_edit" });
    expect(events.map((e) => e.name)).toEqual(["memory.updated"]);
    expect(events[0]?.payload).toEqual({ memoryId: row.id });
  });

  it.each([
    ["blank", "   ", "ai.memory_blank", 400],
    ["too long", "x".repeat(MAX + 1), "ai.memory_too_long", 400],
    ["duplicate", "OTHER fact", "ai.memory_duplicate", 409],
  ])("rejects a %s fact", async (_name, fact, code, status) => {
    const { call, add, events } = await setup();
    const row = await add("likes tea", "user_answer", 1);
    await add("other fact", "user_answer", 2);
    const res = await call("PUT", `/memories/${row.id}`, { fact });
    expect(res.statusCode).toBe(status);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(ApiErrorSchema.parse(body.error).code).toBe(code);
    expect(events).toEqual([]);
    expect((await call("GET", "/memories")).json().data.memories.map((m: any) => m.fact)).toContain(
      "likes tea",
    );
  });

  it("allows saving the same text again and answers 404 for unknown or foreign facts", async () => {
    const { call, add } = await setup();
    const row = await add("likes tea", "user_answer", 1);
    const proposal = await add("maybe", "model_proposal", 2);
    expect((await call("PUT", `/memories/${row.id}`, { fact: "Likes tea" })).statusCode).toBe(200);
    for (const [id, user] of [
      ["missing", "u1"],
      [row.id, "u2"],
      [proposal.id, "u1"],
    ] as const) {
      const res = await call("PUT", `/memories/${id}`, { fact: "new" }, user);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("ai.memory_not_found");
    }
    expect((await call("PUT", `/memories/${row.id}`, {})).statusCode).toBe(400);
  });
});

describe("DELETE /memories/:id", () => {
  it("deletes with a contract response and announces memory.deleted", async () => {
    const { call, add, events } = await setup();
    const row = await add("likes tea", "user_answer", 1);
    const res = await call("DELETE", `/memories/${row.id}`);
    expect(DeleteMemoryResponseSchema.parse(res.json())).toEqual({ ok: true, data: {} });
    expect(events.map((e) => e.name)).toEqual(["memory.deleted"]);
    const again = await call("DELETE", `/memories/${row.id}`);
    expect(again.statusCode).toBe(404);
    expect(again.json().error.code).toBe("ai.memory_not_found");
  });
});
