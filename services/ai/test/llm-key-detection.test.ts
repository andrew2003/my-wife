import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SaveKeyResponseSchema, SaveLlmKeyRequestSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import {
  createModelCatalog,
  detectProvider,
  InMemoryLlmKeyStore,
  pickDefaultModel,
  type ModelCatalog,
} from "../src/keys";

const MASTER = randomBytes(32).toString("base64");
const KEYS = {
  anthropic: "sk-ant-api03-SECRETSECRET1234",
  openrouter: "sk-or-v1-SECRETSECRET1234",
  google: "AIzaSECRETSECRET1234567",
  openai: "sk-proj-SECRETSECRET1234",
} as const;

describe("detectProvider", () => {
  it.each([
    [KEYS.anthropic, "anthropic"],
    [KEYS.openrouter, "openrouter"],
    [KEYS.google, "google"],
    [KEYS.openai, "openai"],
    ["  " + KEYS.anthropic + " ", "anthropic"],
    ["random-token", null],
    ["", null],
  ])("%s -> %s", (key, expected) => expect(detectProvider(key)).toBe(expected));
});

describe("pickDefaultModel", () => {
  it("prefers a balanced model, falls back to the first, and null for an empty list", () => {
    expect(pickDefaultModel("anthropic", ["claude-haiku-1", "claude-sonnet-1"])).toBe(
      "claude-sonnet-1",
    );
    expect(pickDefaultModel("google", ["a", "b"])).toBe("a");
    expect(pickDefaultModel("openai", [])).toBeNull();
  });
});

describe("createModelCatalog", () => {
  it("calls the provider with the key and parses the list, without leaking the key in errors", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-pro" }] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const models = await createModelCatalog(fetchFn).listModels("google", KEYS.google);
    expect(models).toEqual(["gemini-pro"]);
    expect(calls[0]?.url).toContain("generativelanguage.googleapis.com");
    expect(calls[0]?.headers["x-goog-api-key"]).toBe(KEYS.google);

    const denied = (async () =>
      new Response(KEYS.google, { status: 401 })) as unknown as typeof fetch;
    const error = await createModelCatalog(denied)
      .listModels("openai", KEYS.google)
      .catch((e: Error) => e);
    expect(String(error)).not.toContain(KEYS.google);
  });
});

async function setup(catalog: ModelCatalog) {
  const logs: string[] = [];
  const events: { name: string; payload: unknown }[] = [];
  const keyStore = new InMemoryLlmKeyStore();
  const app = await createApp(
    loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "debug",
      UI_LANGUAGE: "en",
      SECRETS_MASTER_KEY: MASTER,
    }),
    {
      keyStore,
      modelCatalog: catalog,
      readSettings: async () => ({}),
      logStream: new Writable({
        write(chunk, _e, cb) {
          logs.push(String(chunk));
          cb();
        },
      }),
      publish: async (e) => {
        events.push(e);
      },
    },
  );
  return { app, logs, events, keyStore };
}
type App = Awaited<ReturnType<typeof createApp>>;
const post = (app: App, payload: object) =>
  app.inject({ method: "POST", url: "/keys", headers: { "x-user-id": "u1" }, payload });

describe("POST /keys with only a key", () => {
  it("recognises the provider, tests the key and returns the provider's model list", async () => {
    const seen: [string, string][] = [];
    const { app, events } = await setup({
      listModels: async (provider, apiKey) => {
        seen.push([provider, apiKey]);
        return ["gpt-mini", "gpt-4o"];
      },
    });
    const res = await post(app, { apiKey: KEYS.openai });
    expect(res.statusCode).toBe(200);
    expect(seen).toEqual([["openai", KEYS.openai]]);
    const body = SaveKeyResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.models).toEqual(["gpt-mini", "gpt-4o"]);
    expect(body.data.key).toMatchObject({ provider: "openai", model: "gpt-4o", valid: true });
    expect(events.map((e) => e.name)).toEqual(["llm_key.saved"]);
  });

  it("marks the key invalid when the test call fails and returns no models", async () => {
    const { app, events } = await setup({
      listModels: async () => {
        throw new Error("401");
      },
    });
    const res = await post(app, { apiKey: KEYS.anthropic });
    expect(res.json().data.key.valid).toBe(false);
    expect(res.json().data.models).toEqual([]);
    expect(events.map((e) => e.name)).toEqual(["llm_key.invalid"]);
  });

  it("answers 422 when the provider cannot be recognised and makes no call", async () => {
    let called = false;
    const { app, keyStore } = await setup({
      listModels: async () => {
        called = true;
        return [];
      },
    });
    const res = await post(app, { apiKey: "mystery-token-123456" });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toEqual({ code: "ai.provider_unknown" });
    expect(called).toBe(false);
    expect(keyStore.dump()).toHaveLength(0);
  });

  it("never lets the key reach a response, a log line, an event or the store in the clear", async () => {
    const { app, logs, events, keyStore } = await setup({
      listModels: async (_p, apiKey) => {
        throw new Error(`failed for ${apiKey}`);
      },
    });
    const ok = await setup({ listModels: async () => ["m"] });
    const outputs: string[] = [];
    for (const [ctx, key] of [
      [{ app, logs, events, keyStore }, KEYS.anthropic],
      [ok, KEYS.google],
    ] as const) {
      const res = await post(ctx.app, { apiKey: key });
      const listed = await ctx.app.inject({
        method: "GET",
        url: "/keys",
        headers: { "x-user-id": "u1" },
      });
      outputs.push(res.body, listed.body, ctx.logs.join(""), JSON.stringify(ctx.events));
      outputs.push(JSON.stringify(ctx.keyStore.dump()));
      for (const text of outputs) expect(text).not.toContain(key);
    }
  });
});

describe("the old save request", () => {
  it("is replaced: provider, model and role are rejected", async () => {
    const { app } = await setup({ listModels: async () => ["m"] });
    const old = { provider: "anthropic", model: "m1", role: "primary", apiKey: KEYS.anthropic };
    expect(SaveLlmKeyRequestSchema.safeParse(old).success).toBe(false);
    const res = await post(app, old);
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(KEYS.anthropic);
    expect((await post(app, { apiKey: KEYS.anthropic })).statusCode).toBe(200);
  });
});
