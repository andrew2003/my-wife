import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ListKeysResponseSchema,
  ListModelsResponseSchema,
  TestKeyResponseSchema,
} from "@my-wife/contracts";
import { createApp, type AiDeps } from "../src/app";
import {
  createModelCatalog,
  InMemoryLlmKeyStore,
  ModelListError,
  type ModelCatalog,
} from "../src/keys";

const SECRET = "SECRETSECRET1234";
const KEY = `sk-ant-api03-${SECRET}`;
const T0 = "2026-12-20T08:00:00.000Z";
const T1 = "2026-12-21T09:30:00.000Z";
const MODELS = ["claude-haiku-1", "claude-sonnet-1"];

type Outcome = string[] | number | "network";

async function setup() {
  const logs: string[] = [];
  const events: string[] = [];
  const state: { outcome: Outcome; at: string } = { outcome: MODELS, at: T0 };
  const store = new InMemoryLlmKeyStore();
  const catalog: ModelCatalog = {
    listModels: async () => {
      // A failure may quote the key, as a real client error could.
      if (state.outcome === "network") throw new Error(`connect failed for ${KEY}`);
      if (typeof state.outcome === "number") throw new ModelListError(state.outcome);
      return state.outcome;
    },
  };
  const app = await createApp(
    loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "debug",
      SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
    }),
    {
      keyStore: store,
      modelCatalog: catalog,
      readSettings: async () => ({}),
      now: () => new Date(state.at),
      publish: (async (e) => void events.push(e.name)) as NonNullable<AiDeps["publish"]>,
      logStream: new Writable({
        write(chunk, _enc, done) {
          logs.push(String(chunk));
          done();
        },
      }),
    },
  );
  const bodies: string[] = [];
  const call = async (method: "GET" | "POST", url: string, payload?: object, user = "u1") => {
    const res = await app.inject({
      method,
      url,
      headers: { "x-user-id": user },
      ...(payload ? { payload } : {}),
    });
    bodies.push(res.body);
    return res;
  };
  const save = () => call("POST", "/keys", { apiKey: KEY });
  const test = async (user?: string) => {
    const body = TestKeyResponseSchema.parse(
      (await call("POST", "/keys/test", undefined, user)).json(),
    );
    if (!body.ok) throw new Error(body.error.code);
    return body.data;
  };
  const models = async (user?: string) => {
    const body = ListModelsResponseSchema.parse(
      (await call("GET", "/models", undefined, user)).json(),
    );
    if (!body.ok) throw new Error(body.error.code);
    return body.data;
  };
  const listed = async () => {
    const body = ListKeysResponseSchema.parse((await call("GET", "/keys")).json());
    if (!body.ok) throw new Error(body.error.code);
    return body.data.keys[0]!;
  };
  const noLeak = () => {
    for (const text of [logs.join(""), bodies.join("")]) expect(text).not.toContain(SECRET);
  };
  return { app, store, state, events, call, save, test, models, listed, noLeak };
}

describe("stored facts of a key", () => {
  it("records the test and the list when the key is saved", async () => {
    const s = await setup();
    await s.save();
    expect((await s.listed()).lastTest).toEqual({ at: T0, result: "ok" });
    expect(await s.models()).toEqual({
      models: MODELS,
      fetchedAt: T0,
      lastTest: { at: T0, result: "ok" },
    });
    s.noLeak();
  });

  it("is empty without a stored key", async () => {
    const s = await setup();
    expect(await s.models()).toEqual({ models: [], fetchedAt: null, lastTest: null });
    const res = await s.call("POST", "/keys/test");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, error: { code: "ai.key_not_found" } });
  });

  it("refreshes the time and the list on a successful test and keeps the model", async () => {
    const s = await setup();
    await s.save();
    s.state.at = T1;
    s.state.outcome = ["claude-opus-2"];
    const data = await s.test();
    expect(data.key).toMatchObject({
      model: "claude-sonnet-1",
      valid: true,
      lastTest: { at: T1, result: "ok" },
    });
    expect(data).toMatchObject({ models: ["claude-opus-2"], fetchedAt: T1 });
    expect((await s.models()).models).toEqual(["claude-opus-2"]);
    expect(s.events).toEqual(["llm_key.saved"]);
    s.noLeak();
  });

  it.each([
    ["a network failure", "network" as const],
    ["a rate limit", 429],
    ["a server error", 503],
    ["an empty list", [] as string[]],
  ])("keeps a good key valid and the old list on %s", async (_name, outcome) => {
    const s = await setup();
    await s.save();
    s.state.at = T1;
    s.state.outcome = outcome;
    const data = await s.test();
    expect(data.key).toMatchObject({ valid: true, lastTest: { at: T1, result: "unreachable" } });
    expect(data).toMatchObject({ models: MODELS, fetchedAt: T0 });
    expect(await s.app.llmKeys.resolve("u1", "primary")).not.toBeNull();
    expect(s.events).toEqual(["llm_key.saved"]);
    s.noLeak();
  });

  it.each([400, 401, 403])(
    "marks the key invalid when refused (%i) and recovers on a later test",
    async (status) => {
      const s = await setup();
      await s.save();
      s.state.outcome = status;
      s.state.at = T1;
      const data = await s.test();
      expect(data.key).toMatchObject({ valid: false, lastTest: { at: T1, result: "refused" } });
      expect(data).toMatchObject({ models: MODELS, fetchedAt: T0 });
      expect(await s.app.llmKeys.resolve("u1", "primary")).toBeNull();
      await s.test();
      expect(s.events).toEqual(["llm_key.saved", "llm_key.invalid"]);
      s.state.outcome = MODELS;
      expect((await s.test()).key.valid).toBe(true);
      expect(s.events).toEqual(["llm_key.saved", "llm_key.invalid", "llm_key.saved"]);
      s.noLeak();
    },
  );

  it("picks a model when a key saved during an outage is tested successfully", async () => {
    const s = await setup();
    s.state.outcome = "network";
    await s.save();
    expect(await s.listed()).toMatchObject({
      valid: false,
      model: "unknown",
      lastTest: { at: T0, result: "unreachable" },
    });
    expect(await s.models()).toMatchObject({ models: [], fetchedAt: null });
    s.state.outcome = MODELS;
    expect((await s.test()).key).toMatchObject({ valid: true, model: "claude-sonnet-1" });
    s.noLeak();
  });

  it("keeps each user's facts private", async () => {
    const s = await setup();
    await s.save();
    expect(await s.models("u2")).toEqual({ models: [], fetchedAt: null, lastTest: null });
    expect((await s.call("POST", "/keys/test", undefined, "u2")).statusCode).toBe(404);
  });

  it("keeps the facts when the model of the same key is switched", async () => {
    const s = await setup();
    await s.save();
    // What a passed handover test calls.
    await s.app.llmKeys.saveChosen("u1", {
      provider: "anthropic",
      model: "claude-haiku-1",
      role: "primary",
      apiKey: KEY,
    });
    expect((await s.listed()).model).toBe("claude-haiku-1");
    expect(await s.models()).toMatchObject({ models: MODELS, fetchedAt: T0 });
  });

  it("answers a failing store with a code and without the key", async () => {
    const s = await setup();
    await s.save();
    s.store.recordTest = async () => {
      throw new Error(`write failed for ${KEY}`);
    };
    const res = await s.call("POST", "/keys/test");
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ ok: false, error: { code: "ai.key_test_failed" } });
    s.noLeak();
  });
});

describe("model catalog", () => {
  it("reports the status of a failed list without the key", async () => {
    const catalog = createModelCatalog(
      (async () => new Response("nope", { status: 401 })) as typeof fetch,
    );
    const error = await catalog.listModels("anthropic", KEY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelListError);
    expect((error as ModelListError).status).toBe(401);
    expect(String(error)).not.toContain(SECRET);
  });
});
