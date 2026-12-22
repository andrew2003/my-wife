import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { openKeyStore, type ModelCatalog } from "../src/keys";

const url = process.env.DATABASE_URL;
const MASTER = randomBytes(32).toString("base64");
const SECRET = "sk-ant-test-STORED-secret-1234567890";
const BAD_SECRET = "sk-ant-bad-STORED-0987654321";

const catalog: ModelCatalog = {
  listModels: async (_provider, apiKey) => {
    if (apiKey.startsWith("sk-ant-bad")) throw new Error("401");
    return ["claude-sonnet-x"];
  },
};

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("LLM key store (PostgreSQL)", () => {
  const logs: string[] = [];
  const bodies: string[] = [];

  /** One service process: a fresh pool, store and app over the same database. */
  async function start() {
    const keys = await openKeyStore(url!);
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logs.push(String(chunk));
        cb();
      },
    });
    const app = createApp(
      loadConfig({
        SESSION_SECRET: "x".repeat(32),
        LOG_LEVEL: "debug",
        SECRETS_MASTER_KEY: MASTER,
      }),
      { keyStore: keys.store, modelCatalog: catalog, logStream, readSettings: async () => ({}) },
    );
    const call = async (
      method: "GET" | "POST" | "DELETE",
      path: string,
      userId: string,
      payload?: object,
    ) => {
      const res = await app.inject({
        method,
        url: path,
        headers: { "x-user-id": userId },
        ...(payload ? { payload } : {}),
      });
      bodies.push(res.body);
      return res;
    };
    const stop = async () => void (await app.close(), await keys.close());
    return { app, store: keys.store, call, stop };
  }

  const clear = async () => {
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DELETE FROM ai.llm_key"));
    await handle.close();
  };
  beforeAll(async () => {
    await (await openKeyStore(url!)).close();
    await clear();
  });
  afterAll(clear);

  it("still lists and uses a saved key after a restart", async () => {
    const first = await start();
    const saved = await first.call("POST", "/keys", "u1", { apiKey: SECRET });
    expect(saved.statusCode).toBeLessThan(300);
    await first.stop();

    const second = await start();
    const listed = (await second.call("GET", "/keys", "u1")).json().data;
    expect(listed.keys).toEqual([saved.json().data.key]);
    expect(await second.app.llmKeys.resolve("u1", "primary")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-x",
      apiKey: SECRET,
    });
    expect((await second.call("GET", "/keys", "u2")).json().data.keys).toEqual([]);
    await second.stop();
  });

  it("keeps only ciphertext at rest and never answers or logs a key", async () => {
    const service = await start();
    await service.call("POST", "/keys", "u3", { apiKey: SECRET });
    await service.call("POST", "/keys", "u4", { apiKey: BAD_SECRET });
    await service.call("GET", "/keys", "u3");
    await service.stop();

    const handle = createDb(url!);
    const rows = await handle.db.execute(sql.raw("SELECT * FROM ai.llm_key"));
    await handle.close();
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const dump of [JSON.stringify(rows.rows), bodies.join(""), logs.join("")]) {
      expect(dump).not.toContain("STORED");
    }
  });

  it("keeps one key per role and keeps a working key when an invalid one is sent", async () => {
    const service = await start();
    await service.call("POST", "/keys", "u5", { apiKey: SECRET });
    const second = await service.call("POST", "/keys", "u5", { apiKey: `${SECRET}-next` });
    await service.call("POST", "/keys", "u5", { apiKey: BAD_SECRET });
    expect(await service.store.list("u5")).toHaveLength(1);
    expect((await service.store.getByRole("u5", "primary"))?.keyId).toBe(
      second.json().data.key.keyId,
    );
    await service.stop();
  });

  it("keeps the last test and the model list across a restart", async () => {
    const first = await start();
    await first.call("POST", "/keys", "u7", { apiKey: SECRET });
    const tested = (await first.call("POST", "/keys/test", "u7")).json().data;
    await first.stop();

    const second = await start();
    expect((await second.call("GET", "/keys", "u7")).json().data.keys).toEqual([tested.key]);
    expect((await second.call("GET", "/models", "u7")).json().data).toEqual({
      models: ["claude-sonnet-x"],
      fetchedAt: tested.fetchedAt,
      lastTest: tested.key.lastTest,
    });
    await second.stop();
  });

  it("keeps the last four characters in their own column; a row without them still reads", async () => {
    const first = await start();
    await first.call("POST", "/keys", "u8", { apiKey: SECRET });
    await first.stop();

    const handle = createDb(url!);
    const column = () =>
      handle.db.execute(sql.raw("SELECT last_four FROM ai.llm_key WHERE user_id = 'u8'"));
    expect((await column()).rows).toEqual([{ last_four: "7890" }]);
    const second = await start();
    expect((await second.call("GET", "/keys", "u8")).json().data.keys[0].lastFour).toBe("7890");

    // As a row written before this column existed.
    await handle.db.execute(sql.raw("UPDATE ai.llm_key SET last_four = NULL WHERE user_id = 'u8'"));
    await handle.close();
    const listed = await second.call("GET", "/keys", "u8");
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data.keys[0].lastFour).toBeNull();
    await second.stop();
  });

  it("pages by key id and deletes only the owner's key, for good", async () => {
    const first = await start();
    const base = { userId: "u6", provider: "anthropic" as const, model: "m", valid: true };
    const sealed = { keyId: "1", payload: "x" };
    await first.store.put({ ...base, keyId: "key_b", role: "primary", sealed });
    await first.store.put({ ...base, keyId: "key_a", role: "fallback", sealed });
    const page = await first.store.listPage("u6", 1, null);
    expect([page.items.map((k) => k.keyId), page.next]).toEqual([["key_a"], "key_a"]);
    const rest = await first.store.listPage("u6", 1, page.next);
    expect([rest.items.map((k) => k.keyId), rest.next]).toEqual([["key_b"], null]);
    expect(await first.store.delete("u2", "key_a")).toBe(false);
    expect(await first.store.delete("u6", "key_a")).toBe(true);
    await first.stop();

    const second = await start();
    expect((await second.store.list("u6")).map((k) => k.keyId)).toEqual(["key_b"]);
    await second.stop();
  });
});
