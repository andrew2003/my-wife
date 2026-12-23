import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createDeployedApp } from "../src/deployed";
import { createHttpProvider } from "../src/llm";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});

const API_KEY = "sk-ant-test-secret-key";
const NOW = new Date("2026-12-23T03:00:00.000Z");

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const anthropic = (...content: unknown[]) => json(200, { content });
const say = (text: string) => ({ type: "text", text });
const toolUse = (name: string, input: unknown) => ({ type: "tool_use", id: "t1", name, input });

type Call = { url: string; body: Record<string, any>; userId?: string };

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function deployed(
  o: {
    model?: (call: Call) => Response;
    models?: string[];
    settings?: Record<string, unknown>;
  } = {},
) {
  const calls: Call[] = [];
  const writes: Call[] = [];
  const entries: any[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call = { url: String(url), body: JSON.parse(String(init.body)) };
    if (!call.url.startsWith("https://")) {
      writes.push({ ...call, userId: headers["x-user-id"] });
      return json(200, { ok: true, data: {} });
    }
    calls.push(call);
    return o.model ? o.model(call) : anthropic(say("Hello"));
  }) as typeof fetch;
  const app = await createDeployedApp(config, {
    identityUrl: "http://identity:4001",
    fetchFn,
    now: () => NOW,
    nats: {
      subscribe: () => ({ unsubscribe: () => {}, async *[Symbol.asyncIterator]() {} }),
      publish: () => {},
    } as never,
    readSettings: async () => o.settings ?? {},
    readLocale: async () => null,
    recordThreadEntry: async (_userId, entry) => void entries.push(entry),
    modelCatalog: { listModels: async () => o.models ?? ["claude-haiku-5", "claude-sonnet-5"] },
  });
  apps.push(app);
  await app.llmKeys.save("u1", { apiKey: API_KEY });
  const post = async (payload: object, headers: Record<string, string> = {}) =>
    (
      await app.inject({
        method: "POST",
        url: "/chat/message",
        headers: { "x-user-id": "u1", ...headers },
        payload,
      })
    ).json().data;
  const chat = async (text: string) => (await post({ text })).reply.text as string;
  return { app, calls, writes, entries, post, chat };
}

describe("history in the deployed chat", () => {
  it("sends the earlier messages with the new one", async () => {
    const t = await deployed();
    await t.chat("I like rice");
    await t.chat("what do I like?");
    expect(t.calls[1]!.body.messages).toEqual([
      { role: "user", content: "I like rice" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "what do I like?" },
    ]);
  });

  it("keeps only ai.recent_messages_kept messages and starts with the user", async () => {
    const t = await deployed({ settings: { "ai.recent_messages_kept": 3 } });
    for (const text of ["one", "two", "three"]) await t.chat(text);
    expect(t.calls[2]!.body.messages).toEqual([
      { role: "user", content: "two" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "three" },
    ]);
  });

  it("gives untrusted content no history, no tools and no commands", async () => {
    const t = await deployed({
      model: () => anthropic(say("noted"), toolUse("create_task", { title: "x" })),
    });
    await t.post({ text: "hi" });
    t.writes.length = 0;
    await t.post({ text: "/spend 45k", untrusted: true }, { "x-chat-channel": "telegram" });
    const body = t.calls[1]!.body;
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].content).toContain("<untrusted_data");
    expect(body.tools).toBeUndefined();
    expect(t.writes).toEqual([]);
  });
});

describe("quick capture in the deployed chat", () => {
  it("offers the two capture tools and the date", async () => {
    const t = await deployed();
    await t.chat("hi");
    const { tools } = t.calls[0]!.body;
    expect(tools.map((x: any) => x.name)).toEqual(["record_cash_expense", "create_task"]);
    expect(tools[0].input_schema.required).toEqual(["amountVnd"]);
    expect(JSON.stringify(tools[1].input_schema)).toContain("Today is Wednesday 2026-12-23");
  });

  it("records a proposed expense through budget", async () => {
    const t = await deployed({
      model: () => anthropic(toolUse("record_cash_expense", { amountVnd: 35000, note: "milk" })),
    });
    const reply = await t.chat("bought milk 35k cash");
    expect(t.writes).toEqual([
      {
        url: "http://localhost:4002/budget/cash-expenses",
        body: { amountVnd: 35000, note: "milk" },
        userId: "u1",
      },
    ]);
    expect(reply).toBe("Cash expense recorded: 35000 VND milk");
  });

  it.each([
    ["tomorrow", "2026-12-24"],
    [undefined, "2026-12-23"],
  ])("creates a proposed task through schedule (day %s)", async (day, expected) => {
    const t = await deployed({
      model: () => anthropic(say("Sure."), toolUse("create_task", { title: "Buy rice", day })),
    });
    const reply = await t.chat("remind me to buy rice");
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0]!.url).toMatch(/\/tasks$/);
    expect(t.writes[0]!.body).toMatchObject({ title: "Buy rice", day: expected });
    expect(reply).toContain("Buy rice");
  });

  it("writes nothing for an invalid proposal", async () => {
    const t = await deployed({
      model: () => anthropic(toolUse("record_cash_expense", { amountVnd: -5 })),
    });
    const reply = await t.chat("spent");
    expect(t.writes).toEqual([]);
    expect(reply).toContain("could not save");
  });

  const request = {
    system: "s",
    userText: "u",
    locale: "en" as const,
    history: [{ role: "assistant" as const, text: "a" }],
    tools: [{ name: "create_task" as const, description: "d", parameters: { type: "object" } }],
  };
  const args = { title: "Rice" };

  it.each([
    [
      "openai",
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ function: { name: "create_task", arguments: JSON.stringify(args) } }],
            },
          },
        ],
      },
    ],
    [
      "google",
      { candidates: [{ content: { parts: [{ functionCall: { name: "create_task", args } }] } }] },
    ],
  ])("reads a tool call of %s", async (provider, reply) => {
    let body: any;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return json(200, reply);
    }) as typeof fetch;
    const res = await createHttpProvider(
      { provider, model: "m", apiKey: API_KEY },
      fetchFn,
    ).complete(request);
    expect(res.toolCalls).toEqual([{ tool: "create_task", args }]);
    expect(JSON.stringify(body)).toContain('"create_task"');
  });
});

describe("fallback model in the deployed chat", () => {
  const failingSonnet = (call: Call) =>
    call.body.model === "claude-sonnet-5" ? json(500, {}) : anthropic(say("backup"));

  it("answers with another model of the same key after the primary keeps failing", async () => {
    const t = await deployed({ model: failingSonnet });
    for (let i = 0; i < 3; i++) await t.chat("hi");
    const reply = await t.chat("hi");
    expect(reply).toMatch(/backup$/);
    expect(reply).not.toBe("backup");
    expect(t.calls.at(-1)!.body.model).toBe("claude-haiku-5");
  });

  it("is degraded when the key offers no other model", async () => {
    const t = await deployed({ model: failingSonnet, models: ["claude-sonnet-5"] });
    for (let i = 0; i < 2; i++) await t.chat("hi");
    const data = await t.post({ text: "hi" });
    expect(data.degraded).toBe(true);
    expect((await t.post({ text: "hi" })).degraded).toBe(true);
  });
});

describe("a message forwarded from a chat channel", () => {
  it.each(["telegram", "discord"])("is stored in the thread with origin %s", async (channel) => {
    const t = await deployed();
    await t.post({ text: "hi" }, { "x-chat-channel": channel });
    expect(t.entries[0]).toMatchObject({ author: "user", origin: channel, text: "hi" });
  });

  it("is stored as web for any other header value", async () => {
    const t = await deployed();
    await t.post({ text: "hi" }, { "x-chat-channel": "sms" });
    expect(t.entries[0]).toMatchObject({ origin: "web" });
  });
});
