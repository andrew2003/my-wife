import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, createModelCheck } from "../src/index";
import { InMemoryLlmKeyStore } from "../src/keys";
import { createHttpProvider } from "../src/llm/http-provider";
import { runHandoverTest } from "../src/handover";
import { FakeLlmProvider } from "../src/llm";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
});
const KEY = "sk-ant-secret-key-123456";

const category = (name: string, weeklyLimitVnd: number, remainingVnd: number) => ({
  category: {
    id: `c-${name}`,
    name,
    shortCode: "X",
    priority: "need",
    kind: "variable",
    countsTowardSurplus: true,
    bankAccountId: "a1",
    cycleLimitVnd: weeklyLimitVnd * 4,
    wantOrder: null,
  },
  weeklyLimitVnd,
  spentVnd: weeklyLimitVnd - remainingVnd,
  remainingVnd,
  cycleSpentVnd: 0,
  cycleRemainingVnd: weeklyLimitVnd * 4,
});

const overview = (categories: unknown[]) => ({
  cycle: {
    id: "cy1",
    sequence: 1,
    weeks: 4,
    firstDay: "2026-12-01",
    state: "running",
    openedAt: "2026-12-01T00:00:00.000Z",
    closedAt: null,
    commitmentId: null,
  },
  weekIndex: 1,
  cycleTotalVnd: 0,
  weekLimitVnd: 0,
  weekSpentVnd: 0,
  cycleSpentVnd: 0,
  cycleRemainingVnd: 0,
  todaySpentVnd: 0,
  todayInVnd: 0,
  weekInVnd: 0,
  cycleInVnd: 0,
  bankAccounts: [],
  categories,
  transactions: [],
  anomalies: [],
});

const lateFault = (id: string, title: string) => ({
  id,
  type: "late_start",
  occurredAt: "2026-12-10T01:00:00.000Z",
  signalRef: `s-${id}`,
  reasonRef: null,
  weightSnapshot: 2,
  points: 2,
  status: "recorded",
  outcome: null,
  faultDeadline: "2026-12-11T01:00:00.000Z",
  waiver: null,
  systemCause: null,
  block: {
    title,
    expectedAt: "2026-12-10T01:00:00.000Z",
    actualAt: null,
    spanSeconds: null,
  },
});

type Reply = { status: number; body?: unknown };
const ok = (data: unknown): Reply => ({ status: 200, body: { ok: true, data } });
const missing: Reply = { status: 404, body: { ok: false } };

interface World {
  budget?: Reply;
  faults?: Reply;
  /** Text the candidate model answers with; defaults to repeating what it was told. */
  answer?: (system: string) => string;
}

function world(w: World = {}) {
  const llm: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const reply = (r: Reply) => new Response(JSON.stringify(r.body ?? {}), { status: r.status });
    if (url.startsWith("http://budget")) return reply(w.budget ?? missing);
    if (url.startsWith("http://rules"))
      return reply(w.faults ?? ok({ faults: [], nextCursor: null }));
    const body = String(init?.body);
    llm.push({ url, headers: init?.headers as Record<string, string>, body });
    const system = (JSON.parse(body) as { system: string }).system;
    const text = w.answer ? w.answer(system) : system;
    return reply({ status: 200, body: { content: [{ type: "text", text }] } });
  }) as typeof fetch;
  const check = createModelCheck({
    budgetUrl: () => "http://budget",
    rulesUrl: () => "http://rules",
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh" }),
    fetchFn,
  });
  return { check, llm };
}

async function say(w: World, command: string) {
  const { check, llm } = world(w);
  const keyStore = new InMemoryLlmKeyStore();
  const app = await createApp(config, {
    keyStore,
    modelCatalog: { listModels: async () => ["claude-sonnet-a", "claude-opus-b"] },
    readSettings: async () => ({}),
    ...check,
  });
  await app.llmKeys.save("u1", { apiKey: KEY });
  const res = await app.inject({
    method: "POST",
    url: "/chat/message",
    headers: { "x-user-id": "u1" },
    payload: { text: command },
  });
  const model = (await keyStore.getByRole("u1", "primary"))?.model;
  return { text: res.json().data.reply.text as string, body: res.body, model, llm };
}

const DATA: World = {
  budget: ok(overview([category("Food", 500000, 125000), category("Fun", 200000, 90000)])),
  faults: ok({
    faults: [lateFault("1", "Coding"), lateFault("2", "Coding"), lateFault("3", "Reading")],
    nextCursor: null,
  }),
};

describe("/model with the wired handover check", () => {
  it("switches to a listed model that answers from the user's current data", async () => {
    const out = await say(DATA, "/model claude-opus-b");
    expect(out.text).toContain("claude-opus-b");
    expect(out.model).toBe("claude-opus-b");
    expect(out.llm).toHaveLength(2);
    expect(out.llm[0]!.body).toContain("Food");
    expect(out.llm[0]!.body).toContain("125000");
    expect(out.llm[1]!.body).toContain("Coding");
    expect(out.body).not.toContain(KEY);
  });

  it("switches for a user with no budget and no late starts", async () => {
    const out = await say({}, "/model claude-opus-b");
    expect(out.model).toBe("claude-opus-b");
    expect(out.llm).toHaveLength(1);
    expect(out.llm[0]!.body).toContain("Asia/Ho_Chi_Minh");
  });

  it("keeps the old model when the answers are wrong", async () => {
    const out = await say({ ...DATA, answer: () => "No idea" }, "/model claude-opus-b");
    expect(out.model).toBe("claude-sonnet-a");
    expect(out.text).toContain("category_left");
  });

  it.each([
    ["budget", { budget: { status: 500 } }],
    ["rules", { faults: { status: 500 } }],
  ])("enables nothing when the %s data cannot be read", async (_name, w) => {
    const out = await say(w, "/model claude-opus-b");
    expect(out.model).toBe("claude-sonnet-a");
    expect(out.llm).toEqual([]);
  });
});

describe("handover facts", () => {
  const ids = async (w: World) => (await world(w).check.handoverFacts("u1")).map((f) => f.id);

  it("skips the late task question on a tie", async () => {
    const tie = ok({ faults: [lateFault("1", "A"), lateFault("2", "B")], nextCursor: null });
    expect(await ids({ faults: tie })).toEqual(["time_zone"]);
  });

  it("does not count faults the system waived", async () => {
    const waived = (id: string, title: string) => ({
      ...lateFault(id, title),
      status: "final",
      outcome: "waived_system",
    });
    const faults = ok({
      faults: [waived("1", "Coding"), waived("2", "Coding"), lateFault("3", "Reading")],
      nextCursor: null,
    });
    const [fact] = await world({ faults }).check.handoverFacts("u1");
    expect(fact).toMatchObject({ id: "late_task", expected: "Reading" });
    expect(JSON.stringify(fact!.data)).not.toContain("Coding");
  });

  it("names the other late tasks, so a longer title cannot stand in for the answer", async () => {
    const faults = ok({
      faults: [lateFault("1", "Code"), lateFault("2", "Code"), lateFault("3", "Code review")],
      nextCursor: null,
    });
    const [fact] = await world({ faults }).check.handoverFacts("u1");
    expect(fact).toMatchObject({ expected: "Code", others: ["Code review"] });
  });

  it("skips the budget question when no category has money left", async () => {
    const budget = ok(overview([category("Food", 500000, -1000)]));
    expect(await ids({ budget })).toEqual(["time_zone"]);
  });

  it("asks about the category with the largest weekly limit", async () => {
    const [fact] = await world(DATA).check.handoverFacts("u1");
    expect(fact).toMatchObject({
      id: "category_left",
      expected: "125000",
      params: { category: "Food" },
    });
  });
});

describe("grading a figure", () => {
  const grade = async (expected: string, text: string, others?: string[]) => {
    const result = await runHandoverTest({
      provider: new FakeLlmProvider({ reply: () => ({ text, toolCalls: [] }) }),
      facts: [{ id: "budget_left", expected, ...(others ? { others } : {}) }],
      locale: "en",
      role: "primary",
      passRatio: 1,
    });
    return result.state;
  };

  it.each([
    ["125000", "You have 125.000 VND", "passed"],
    ["125000", "125,000 left, 4 days to go", "passed"],
    ["125000", "125 000 đ", "passed"],
    ["125000", "You have 1125000 VND", "failed"],
    ["125000", "1.250.000", "failed"],
    ["125000", "As of 22 125.000 VND", "passed"],
    ["125000", "On day 22 125,000 is left", "passed"],
    ["1250000", "1 250 000 VND", "passed"],
  ])("%s in %s is %s", async (expected, text, state) => {
    expect(await grade(expected, text)).toBe(state);
  });
});

describe("grading a name among longer titles", () => {
  const grade = async (text: string) => {
    const result = await runHandoverTest({
      provider: new FakeLlmProvider({ reply: () => ({ text, toolCalls: [] }) }),
      facts: [{ id: "late_task", expected: "Code", others: ["Code review", "Reading"] }],
      locale: "en",
      role: "primary",
      passRatio: 1,
    });
    return result.state;
  };

  it.each([
    ["You are often late for Code.", "passed"],
    ["Code, more often than Code review.", "passed"],
    ["You are often late for Code review.", "failed"],
    ["CODE  REVIEW", "failed"],
  ])("%s is %s", async (text, state) => {
    expect(await grade(text)).toBe(state);
  });
});

describe("provider adapter", () => {
  const request = { system: "SYS", userText: "Q?", locale: "en" as const };
  it.each([
    [
      "anthropic",
      "https://api.anthropic.com/v1/messages",
      "x-api-key",
      { content: [{ type: "text", text: "A" }] },
    ],
    [
      "openai",
      "https://api.openai.com/v1/chat/completions",
      "authorization",
      { choices: [{ message: { content: "A" } }] },
    ],
    [
      "openrouter",
      "https://openrouter.ai/api/v1/chat/completions",
      "authorization",
      { choices: [{ message: { content: "A" } }] },
    ],
    [
      "google",
      "https://generativelanguage.googleapis.com/v1beta/models/m1:generateContent",
      "x-goog-api-key",
      { candidates: [{ content: { parts: [{ text: "A" }] } }] },
    ],
  ])("calls %s and reads the answer text", async (provider, url, header, body) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const adapter = createHttpProvider({ provider, model: "m1", apiKey: KEY }, (async (
      u: string,
      init: RequestInit,
    ) => {
      calls.push({ url: u, init });
      return new Response(JSON.stringify(body));
    }) as typeof fetch);
    expect((await adapter.complete(request)).text).toBe("A");
    expect(calls[0]!.url).toBe(url);
    expect((calls[0]!.init.headers as Record<string, string>)[header]).toContain(KEY);
    expect(String(calls[0]!.init.body)).toContain("SYS");
    expect(calls[0]!.url).not.toContain(KEY);
  });

  it("fails with the status only, never the key or the reply body", async () => {
    const adapter = createHttpProvider(
      { provider: "anthropic", model: "m1", apiKey: KEY },
      (async () => new Response(`bad key ${KEY}`, { status: 401 })) as typeof fetch,
    );
    const error = await adapter.complete(request).catch((e: Error) => e);
    expect(String((error as Error).message)).toBe("llm_call_failed_401");
  });
});
