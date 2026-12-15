import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { FakeLlmProvider, type LlmProvider } from "../src/llm";
import { InMemoryLlmKeyStore } from "../src/keys";
import { renderMessage } from "../src/i18n";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
});

const FACTS = [
  { id: "budget_left", expected: "1.250.000" },
  { id: "late_task", expected: "Coding" },
];
const KEY = "sk-secret-key-123456";
const MODELS = ["gpt-4o", "gpt-5", "gpt-mini"];

const good = () =>
  new FakeLlmProvider({
    reply: () => ({ text: "1250000 left, late for Coding", toolCalls: [] }),
  });
const oneWrong = () =>
  new FakeLlmProvider({
    reply: (r) => ({
      text:
        r.userText === renderMessage({ key: "ai.handover.q.late_task", params: {} }, "en")
          ? "No idea"
          : "1250000 left",
      toolCalls: [],
    }),
  });

async function setup(
  opts: {
    candidate?: LlmProvider;
    ratio?: number;
    saveKey?: boolean;
    valid?: boolean;
    keyStore?: InMemoryLlmKeyStore;
    config?: typeof config;
  } = {},
) {
  const events: { name: string; payload: unknown }[] = [];
  const keyStore = opts.keyStore ?? new InMemoryLlmKeyStore();
  const catalogCalls: string[] = [];
  const app = await createApp(opts.config ?? config, {
    keyStore,
    modelCatalog: {
      listModels: async (_p, apiKey) => {
        catalogCalls.push(apiKey);
        return MODELS;
      },
    },
    keyValidator: { validate: async () => opts.valid !== false },
    readSettings: async () =>
      opts.ratio === undefined ? {} : { "ai.handover_pass_ratio": opts.ratio },
    handoverFacts: async () => FACTS,
    providerFor: () => opts.candidate ?? good(),
    publish: async (e) => {
      events.push(e);
    },
  });
  if (opts.saveKey !== false && !opts.keyStore) {
    await app.llmKeys.save("u1", { apiKey: KEY });
    events.length = 0;
    catalogCalls.length = 0;
  }
  const say = async (text: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/chat/message",
      headers: { "x-user-id": "u1" },
      payload: { text },
    });
    return { body: res.body, text: res.json().data.reply.text as string };
  };
  const aiEvents = () => events.map((e) => e.name).filter((n) => n.startsWith("ai."));
  return { app, say, events, aiEvents, keyStore, catalogCalls };
}

describe("/model in chat", () => {
  it("lists the models the provider offers for the stored key and marks the current one", async () => {
    const { say, catalogCalls } = await setup();
    const out = await say("/model");
    for (const m of MODELS) expect(out.text).toContain(m);
    expect(out.text).toContain("Current model");
    expect(catalogCalls).toEqual([KEY]);
    expect(out.body).not.toContain(KEY);
  });

  it("switches to a listed model that passes the handover test", async () => {
    const { say, events, keyStore } = await setup();
    const out = await say("/model gpt-5");
    expect(out.text).toContain("gpt-5");
    expect((await keyStore.getByRole("u1", "primary"))?.model).toBe("gpt-5");
    const names = events.map((e) => e.name);
    expect(names).toContain("ai.handover_passed");
    expect(names).toContain("ai.model_changed");
    expect(out.body).not.toContain(KEY);
  });

  it("keeps the old model and names the failed question when the test fails", async () => {
    const { say, aiEvents, keyStore } = await setup({ candidate: oneWrong() });
    const before = (await keyStore.getByRole("u1", "primary"))?.model;
    const out = await say("/model gpt-5");
    expect(out.text).toContain("late_task");
    expect((await keyStore.getByRole("u1", "primary"))?.model).toBe(before);
    expect(aiEvents()).toEqual(["ai.handover_failed"]);
  });

  it("uses ai.handover_pass_ratio from the user's settings", async () => {
    const { say, keyStore } = await setup({ candidate: oneWrong(), ratio: 0.5 });
    await say("/model gpt-5");
    expect((await keyStore.getByRole("u1", "primary"))?.model).toBe("gpt-5");
  });

  it("refuses a model the provider does not list, without running the test", async () => {
    const { say, aiEvents, keyStore } = await setup();
    const before = (await keyStore.getByRole("u1", "primary"))?.model;
    const out = await say("/model made-up");
    expect(out.text).toContain("gpt-5");
    expect((await keyStore.getByRole("u1", "primary"))?.model).toBe(before);
    expect(aiEvents()).toEqual([]);
  });

  it("asks for a key first when none is stored", async () => {
    const { say, aiEvents } = await setup({ saveKey: false });
    expect((await say("/model gpt-5")).text).toContain("key");
    expect((await say("/model")).text).toContain("key");
    expect(aiEvents()).toEqual([]);
  });

  it("answers key_invalid with its own message and keeps the old model", async () => {
    const { say, keyStore } = await setup({ valid: false });
    const before = (await keyStore.getByRole("u1", "primary"))?.model;
    const out = await say("/model gpt-5");
    expect(out.text).toContain("rejected");
    expect((await keyStore.getByRole("u1", "primary"))?.model).toBe(before);
  });

  it("answers unavailable when secrets cannot be decrypted, without leaking", async () => {
    const keyStore = new InMemoryLlmKeyStore();
    await setup({ keyStore: undefined, saveKey: true }).then(async (first) => {
      // Copy the stored row into a store that a keyless app will read.
      const row = (await first.keyStore.getByRole("u1", "primary"))!;
      await keyStore.put(row);
    });
    const noSecrets = loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "silent",
      UI_LANGUAGE: "en",
    });
    const { say, aiEvents } = await setup({ keyStore, config: noSecrets });
    const out = await say("/model gpt-5");
    expect(out.text).toContain("unavailable");
    expect(out.body).not.toContain(KEY);
    expect(aiEvents()).toEqual([]);
  });

  it("answers in Vietnamese when the locale is vi", async () => {
    expect(renderMessage({ key: "commands.model.changed", params: { model: "m" } }, "vi")).not.toBe(
      renderMessage({ key: "commands.model.changed", params: { model: "m" } }, "en"),
    );
  });
});
