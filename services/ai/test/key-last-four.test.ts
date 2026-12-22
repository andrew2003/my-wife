import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ListKeysResponseSchema,
  SaveKeyResponseSchema,
  TestKeyResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryLlmKeyStore, keyLastFour } from "../src/keys";

const SECRET = "sk-ant-test-HIDDEN-secret-7q9z";

function setup() {
  const store = new InMemoryLlmKeyStore();
  const logs: string[] = [];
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
      SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
    }),
    {
      keyStore: store,
      modelCatalog: { listModels: async () => ["claude-sonnet-x"] },
      logStream,
      readSettings: async () => ({}),
    },
  );
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { "x-user-id": "u1" },
      ...(payload ? { payload } : {}),
    });
  return { app, store, logs, call };
}

describe("last four characters of a saved key", () => {
  it("is stored at save time and is all the key list carries of the key", async () => {
    const { store, logs, call } = setup();
    const saved = await call("POST", "/keys", { apiKey: SECRET });
    expect(store.dump()[0]?.lastFour).toBe("7q9z");

    const listed = await call("GET", "/keys");
    const tested = await call("POST", "/keys/test");
    const list = ListKeysResponseSchema.parse(listed.json());
    const save = SaveKeyResponseSchema.parse(saved.json());
    const test = TestKeyResponseSchema.parse(tested.json());
    if (!list.ok || !save.ok || !test.ok) throw new Error("expected ok");
    expect(list.data.keys[0]?.lastFour).toBe("7q9z");
    expect(save.data.key.lastFour).toBe("7q9z");
    expect(test.data.key.lastFour).toBe("7q9z");
    for (const text of [saved.body, listed.body, tested.body, logs.join("")]) {
      expect(text).not.toContain("HIDDEN");
      expect(text).not.toContain("secret-7q9z");
    }
  });

  it("is kept for a key stored by the model switch", async () => {
    const { app, call } = setup();
    await app.llmKeys.saveChosen("u1", {
      provider: "anthropic",
      model: "claude-sonnet-x",
      role: "primary",
      apiKey: SECRET,
    });
    expect((await call("GET", "/keys")).json().data.keys[0].lastFour).toBe("7q9z");
  });

  it("is absent for a key saved before the hint existed, and nothing fails", async () => {
    const { store, call } = setup();
    await store.put({
      keyId: "key_old",
      userId: "u1",
      provider: "anthropic",
      model: "claude-sonnet-x",
      role: "primary",
      valid: true,
      sealed: { keyId: "1", payload: "x" },
    });
    const listed = await call("GET", "/keys");
    expect(listed.statusCode).toBe(200);
    expect(ListKeysResponseSchema.safeParse(listed.json()).success).toBe(true);
    expect(listed.json().data.keys[0].lastFour).toBeNull();
  });

  // Four characters of a short key would be a large part of it.
  it.each([
    ["sk-a", null],
    ["sk-ant-abcd", null],
    ["sk-ant-12345678", null],
    ["sk-ant-123456789", "6789"],
    ["  sk-ant-123456789\n", "6789"],
    ["  sk-ant-12345678  ", null],
  ])("of %j is %j", (apiKey, expected) => {
    expect(keyLastFour(apiKey)).toBe(expected);
  });

  it("is not exposed for a short key that was saved", async () => {
    const { store, call } = setup();
    const saved = await call("POST", "/keys", { apiKey: "sk-ant-abcd" });
    expect(saved.json().data.key.lastFour).toBeNull();
    expect(store.dump()[0]?.lastFour).toBeNull();
  });
});
