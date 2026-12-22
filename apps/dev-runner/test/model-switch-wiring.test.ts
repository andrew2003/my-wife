/**
 * MW-601: `/model <name>` in the dev runner runs the handover test instead of answering not ready.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createMemoryStore } from "@my-wife/identity";
import { aiDemoOptions } from "../src/ai-options";
import { DEMO_LLM_API_KEY } from "../src/demo-values";
import { startAll, type Runner } from "../src/runner";

const USER = "0190a0a0-0000-7000-8000-000000000601";
const config = loadConfig({
  SESSION_SECRET: "s".repeat(40),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
});

async function call(url: string, body?: unknown) {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-user-id": USER,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}
/** Own commands stay in memory: with ephemeral ports the default identity URL is not served. */
const commandStore = { load: async () => ({ overrides: [], custom: [] }), save: async () => {} };
const modelOf = async (runner: Runner) => {
  const json = (await call(`${runner.urls.ai}/keys`)) as { data: { keys: { model: string }[] } };
  return json.data.keys[0]?.model;
};
const say = async (runner: Runner, text: string) => {
  const json = (await call(`${runner.urls.ai}/chat/message`, { text })) as {
    data: { reply: { text: string } };
  };
  return json.data.reply.text;
};

describe("the demo", () => {
  let runner: Runner;
  beforeAll(async () => {
    const env = { DEMO_LOGIN: "1" };
    runner = await startAll(config, {
      ephemeralPorts: true,
      env,
      identity: { store: createMemoryStore() },
      ai: { ...aiDemoOptions(env), commandStore },
    });
    await call(`${runner.urls.ai}/keys`, { apiKey: DEMO_LLM_API_KEY });
  });
  afterAll(async () => {
    await runner?.stop();
  });

  it("switches to a listed model without calling a provider", async () => {
    expect(await modelOf(runner)).toBe("claude-sonnet-5-5");
    expect(await say(runner, "/model claude-opus-5-5")).toContain("claude-opus-5-5");
    expect(await modelOf(runner)).toBe("claude-opus-5-5");
  });
});

describe("outside the demo", () => {
  let runner: Runner;
  const asked: string[] = [];
  beforeAll(async () => {
    const real = globalThis.fetch;
    // The provider is the only thing replaced: it answers with what it was told.
    vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://api.anthropic.com/")) return real(input, init);
      asked.push(url);
      const { system } = JSON.parse(String(init?.body)) as { system: string };
      return new Response(JSON.stringify({ content: [{ type: "text", text: system }] }));
    }) as typeof fetch);
    runner = await startAll(config, {
      ephemeralPorts: true,
      env: {},
      identity: { store: createMemoryStore() },
      ai: {
        commandStore,
        modelCatalog: { listModels: async () => ["claude-sonnet-a", "claude-opus-b"] },
      },
    });
    await call(`${runner.urls.ai}/keys`, { apiKey: "sk-ant-made-up-key" });
  });
  afterAll(async () => {
    await runner?.stop();
    vi.unstubAllGlobals();
  });

  it("asks the user's provider and switches", async () => {
    expect(await say(runner, "/model claude-opus-b")).toContain("claude-opus-b");
    expect(asked).toEqual(["https://api.anthropic.com/v1/messages"]);
    expect(await modelOf(runner)).toBe("claude-opus-b");
  });
});
