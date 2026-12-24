import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { openKeyStore } from "../src/keys";
import { FakeLlmProvider } from "../src/llm";

const url = process.env.DATABASE_URL;
const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "debug",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
});

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("chat history and tool audit (PostgreSQL)", () => {
  const run = randomUUID().slice(0, 8);
  const user = (name: string) => `${name}-${run}`;
  const logs: string[] = [];

  /** One service process: a fresh pool, stores and app over the same database. */
  async function start(settings: Record<string, unknown> = {}) {
    const stores = await openKeyStore(url!, config);
    const provider = new FakeLlmProvider({
      reply: (request) => ({
        text: "noted",
        toolCalls: request.userText.startsWith("buy")
          ? [{ tool: "record_cash_expense", args: { amountVnd: 35000, note: "SECRETNOTE" } }]
          : [],
      }),
    });
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logs.push(String(chunk));
        cb();
      },
    });
    const app = createApp(config, {
      provider,
      logStream,
      conversationStore: stores.conversations,
      auditLog: stores.audit,
      memoryStore: stores.memories,
      readSettings: async () => settings,
      recordThreadEntry: async () => {},
      toolBackends: { recordCashExpense: async () => ({}) },
    });
    const send = (userId: string, text: string) =>
      app.inject({
        method: "POST",
        url: "/chat/message",
        headers: { "x-user-id": userId },
        payload: { text },
      });
    const stop = async () => void (await app.close(), await stores.close());
    return { provider, send, stop, stores };
  }

  const dump = async (table: string) => {
    const handle = createDb(url!);
    const rows = await handle.db.execute(sql.raw(`SELECT * FROM ai.${table}`));
    await handle.close();
    return JSON.stringify(rows.rows);
  };
  beforeAll(async () => {
    await (await openKeyStore(url!, config)).close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    for (const table of ["conversation_turn", "audit_log"])
      await handle.db.execute(sql.raw(`DELETE FROM ai.${table} WHERE user_id LIKE '%-${run}'`));
    await handle.close();
  });

  it("sends the recent history to the model after a restart, per user", async () => {
    const first = await start();
    await first.send(user("h1"), "PLAINMARK my cat is Miu");
    await first.send(user("h2"), "someone else");
    await first.stop();

    const second = await start();
    await second.send(user("h1"), "what is my cat called?");
    expect(second.provider.requests[0]?.history).toEqual([
      { role: "user", text: "PLAINMARK my cat is Miu" },
      { role: "assistant", text: "noted" },
    ]);
    await second.stop();
  });

  it("keeps only ciphertext at rest and logs no chat text", async () => {
    const service = await start();
    await service.send(user("h3"), "PLAINMARK private words");
    await service.stop();
    expect(await dump("conversation_turn")).not.toContain("PLAINMARK");
    expect(logs.join("")).not.toContain("PLAINMARK");
  });

  it("limits history by `ai.recent_messages_kept`, keeping the order", async () => {
    const first = await start();
    for (const text of ["one", "two", "three"]) await first.send(user("h4"), text);
    await first.stop();

    const second = await start({ "ai.recent_messages_kept": 3 });
    await second.send(user("h4"), "four");
    expect(second.provider.requests[0]?.history?.map((t) => t.text)).toEqual([
      "noted",
      "three",
      "noted",
    ]);
    await second.stop();
  });

  it("compacts only the owner's turns and lists users for the summary job", async () => {
    const service = await start();
    const store = service.stores.conversations!;
    const at = new Date("2026-12-01T00:00:00.000Z");
    const turn = await store.append({
      userId: user("c1"),
      role: "user",
      text: "hi",
      mood: "happy",
      at,
    });
    expect(await store.listActive(user("c1"))).toEqual([turn]);
    expect(await store.usersWithTurns()).toContain(user("c1"));
    await store.compact(user("c2"), [turn.id]);
    expect(await store.listActive(user("c1"))).toHaveLength(1);
    await store.compact(user("c1"), [turn.id]);
    expect(await store.listActive(user("c1"))).toEqual([]);
    await service.stop();
  });

  it("keeps the audit entry of a tool call after a restart, with sealed arguments", async () => {
    const first = await start();
    await first.send(user("a1"), "buy milk 35k");
    await first.stop();

    const second = await start();
    expect(await second.stores.audit.list(user("a1"))).toMatchObject([
      {
        userId: user("a1"),
        tool: "record_cash_expense",
        outcome: "executed",
        args: { amountVnd: 35000, note: "SECRETNOTE" },
      },
    ]);
    expect(await second.stores.audit.list(user("a2"))).toEqual([]);
    await second.stop();
    expect(await dump("audit_log")).not.toContain("SECRETNOTE");
    expect(logs.join("")).not.toContain("SECRETNOTE");
  });

  it("without a master key stores no chat text, and audit entries without arguments", async () => {
    const stores = await openKeyStore(url!);
    expect(stores.conversations).toBeUndefined();
    await stores.audit.append({
      userId: user("a3"),
      tool: "create_task",
      outcome: "executed",
      args: { title: "SECRETTITLE" },
      at: new Date(),
    });
    const [entry] = await stores.audit.list(user("a3"));
    expect(entry).toMatchObject({ tool: "create_task", outcome: "executed" });
    expect(entry?.args).toBeUndefined();
    await stores.close();
  });
});
