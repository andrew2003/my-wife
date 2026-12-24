import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS } from "@my-wife/contracts";
import { createDeployedApp } from "../src/deployed";
import { createApp } from "../src/index";
import { FakeLlmProvider } from "../src/llm";
import {
  InMemoryConversationStore,
  loadSummaryJobConfig,
  startSummaryJob,
} from "../src/conversation";
import { InMemoryMemoryStore } from "../src/memory";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});
const TRIGGER = SETTINGS["ai.summary_trigger_messages"].default;
const KEPT = SETTINGS["ai.recent_messages_kept"].default;

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const fill = async (store: InMemoryConversationStore, n: number, text = (i: number) => `m${i}`) => {
  for (let i = 0; i < n; i += 1)
    await store.append({
      userId: "u1",
      role: i % 2 ? "assistant" : "user",
      text: text(i),
      at: new Date(2026, 0, 1, 0, i),
    });
};

const numbered = () => {
  let n = 0;
  return new FakeLlmProvider({ reply: () => ({ text: `SUMMARY ${(n += 1)}`, toolCalls: [] }) });
};

async function setup(
  provider: FakeLlmProvider,
  summaryBatchMaxChars?: number,
  extra: { summaryMaxLength?: number; now?: () => Date } = {},
) {
  const memoryStore = new InMemoryMemoryStore();
  const conversationStore = new InMemoryConversationStore();
  const app = await createApp(config, {
    provider,
    memoryStore,
    conversationStore,
    readSettings: async () => ({}),
    summaryBatchMaxChars,
    ...extra,
  });
  apps.push(app);
  return { app, memoryStore, conversationStore };
}

describe("scheduled summary job", () => {
  it("summarises the stored turns of a deployed app without any request", async () => {
    vi.useFakeTimers();
    const provider = numbered();
    const conversationStore = new InMemoryConversationStore();
    const memoryStore = new InMemoryMemoryStore();
    const app = await createDeployedApp(config, {
      identityUrl: "http://identity:4001",
      provider,
      conversationStore,
      memoryStore,
      readSettings: async () => ({}),
      summaryIntervalMs: 1_000,
      nats: {
        subscribe: () => ({ unsubscribe: () => {}, async *[Symbol.asyncIterator]() {} }),
        publish: () => {},
      } as never,
    });
    apps.push(app);
    await fill(conversationStore, TRIGGER);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await conversationStore.listActive("u1")).toHaveLength(KEPT);
    expect((await memoryStore.list("u1")).map((m) => m.source)).toEqual(["summary"]);
  });

  it("stops with stop() and never runs two ticks at once", async () => {
    vi.useFakeTimers();
    let release = () => {};
    const run = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const job = startSummaryJob(run, { intervalMs: 10, warn: () => {} });
    await vi.advanceTimersByTimeAsync(35);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(run).toHaveBeenCalledTimes(2);
    release();
    job.stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("reports a failed tick by error name only", async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const job = startSummaryJob(async () => Promise.reject(new TypeError("secret text")), {
      intervalMs: 10,
      warn,
    });
    await vi.advanceTimersByTimeAsync(10);
    job.stop();
    expect(warn).toHaveBeenCalledWith({ errorName: "TypeError" }, expect.any(String));
  });

  it("reads the schedule and batch size from the environment, else the defaults", () => {
    const defaults = loadSummaryJobConfig({});
    expect(defaults).toEqual({
      intervalMs: 15 * 60_000,
      batchMaxChars: 24_000,
      retryAfterMs: 24 * 3_600_000,
    });
    expect(
      loadSummaryJobConfig({ AI_SUMMARY_JOB_MINUTES: "2", AI_SUMMARY_BATCH_CHARS: "500" }),
    ).toEqual({ ...defaults, intervalMs: 120_000, batchMaxChars: 500 });
    expect(loadSummaryJobConfig({ AI_SUMMARY_RETRY_HOURS: "2" }).retryAfterMs).toBe(7_200_000);
    expect(
      loadSummaryJobConfig({ AI_SUMMARY_JOB_MINUTES: "0", AI_SUMMARY_BATCH_CHARS: "x" }),
    ).toEqual(defaults);
  });

  it("does not summarise the same turns twice when runs overlap", async () => {
    const provider = numbered();
    const { app, conversationStore, memoryStore } = await setup(provider);
    await fill(conversationStore, TRIGGER);
    const post = () => app.inject({ method: "POST", url: "/jobs/summaries" });
    await Promise.all([post(), post()]);
    expect(provider.requests).toHaveLength(1);
    expect(await memoryStore.list("u1")).toHaveLength(1);
  });
});

describe("summaries of a large backlog", () => {
  const run = (app: Awaited<ReturnType<typeof createApp>>) =>
    app.inject({ method: "POST", url: "/jobs/summaries" });

  it("sends batches no larger than the limit, oldest first, and keeps the window", async () => {
    const provider = numbered();
    const { app, conversationStore, memoryStore } = await setup(provider, 200);
    await fill(conversationStore, 100);
    expect((await run(app)).json().data.summarised).toBe(1);
    const sent = provider.requests.map((r) => r.userText);
    expect(sent.length).toBeGreaterThan(1);
    for (const text of sent) expect(text.length).toBeLessThanOrEqual(200);
    const lines = sent.flatMap((t) => t.split("\n")).map((l) => l.split(": ")[1]);
    expect(lines).toEqual(Array.from({ length: 100 - KEPT }, (_, i) => `m${i}`));
    expect(await memoryStore.list("u1")).toHaveLength(sent.length);
    expect(await conversationStore.listActive("u1")).toHaveLength(KEPT);
  });

  it("cuts a single message longer than the limit", async () => {
    const provider = numbered();
    const { app, conversationStore } = await setup(provider, 100);
    await fill(conversationStore, TRIGGER, (i) => (i === 0 ? "y".repeat(500) : `m${i}`));
    await run(app);
    for (const r of provider.requests) expect(r.userText.length).toBeLessThanOrEqual(100);
    expect(await conversationStore.listActive("u1")).toHaveLength(KEPT);
  });

  it("keeps what earlier batches stored when a later one fails", async () => {
    let calls = 0;
    const provider = new FakeLlmProvider({
      reply: () => {
        calls += 1;
        if (calls > 1) throw new Error("model down");
        return { text: "FIRST", toolCalls: [] };
      },
    });
    const { app, conversationStore, memoryStore } = await setup(provider, 200);
    await fill(conversationStore, 100);
    await run(app);
    expect((await memoryStore.list("u1")).map((m) => m.fact)).toEqual(["FIRST"]);
    const left = await conversationStore.listActive("u1");
    const summarised = provider.requests[0]!.userText.split("\n").length;
    expect(left).toHaveLength(100 - summarised);
    expect(left[0]?.text).toBe(`m${summarised}`);
  });
});

describe("order of batch summaries", () => {
  it("dates each summary by its last turn, so the newest are the ones recalled", async () => {
    const provider = numbered();
    const { app, conversationStore, memoryStore } = await setup(provider, 100);
    await fill(conversationStore, 100);
    await app.inject({ method: "POST", url: "/jobs/summaries" });
    const batches = provider.requests.map((r) => r.userText.split("\n"));
    expect(batches.length).toBeGreaterThan(5);
    const rows = await memoryStore.list("u1");
    const lastTurn = (lines: string[]) => Number(lines.at(-1)!.split(": m")[1]);
    expect(rows.map((r) => r.createdAt)).toEqual(
      batches.map((lines) => new Date(2026, 0, 1, 0, lastTurn(lines))).reverse(),
    );
    await app.inject({
      method: "POST",
      url: "/chat/message",
      headers: { "x-user-id": "u1" },
      payload: { text: "hi" },
    });
    const system = provider.requests.at(-1)!.system;
    const recalled = [...system.matchAll(/- SUMMARY (\d+)/g)].map((m) => Number(m[1]));
    const newest = Array.from({ length: 5 }, (_, i) => batches.length - i);
    expect(recalled).toEqual(newest);
  });

  it("keeps the dates distinct when turns share a time", async () => {
    const { app, conversationStore, memoryStore } = await setup(numbered(), 100);
    for (let i = 0; i < 60; i += 1)
      await conversationStore.append({
        userId: "u1",
        role: "user",
        text: `m${i}`,
        at: new Date(2026, 0, 1),
      });
    await app.inject({ method: "POST", url: "/jobs/summaries" });
    const rows = await memoryStore.list("u1");
    expect(new Set(rows.map((r) => r.createdAt.getTime())).size).toBe(rows.length);
    expect(rows[0]!.fact).toBe(`SUMMARY ${rows.length}`);
  });
});

describe("a refused summary", () => {
  const run = (app: Awaited<ReturnType<typeof createApp>>) =>
    app.inject({ method: "POST", url: "/jobs/summaries" });

  it("tells the model the longest summary that is accepted", async () => {
    for (const uiLanguage of ["en", "vi"] as const) {
      const provider = numbered();
      const conversationStore = new InMemoryConversationStore();
      const app = await createApp(
        { ...config, uiLanguage },
        { provider, conversationStore, readSettings: async () => ({}), summaryMaxLength: 777 },
      );
      apps.push(app);
      await fill(conversationStore, TRIGGER);
      await run(app);
      expect(provider.requests[0]!.system).toContain("777");
    }
  });

  it("is retried with smaller batches until the backlog is summarised", async () => {
    let n = 0;
    // A model that writes too much when it is given too much.
    const provider = new FakeLlmProvider({
      reply: (r) => ({
        text: r.userText.length > 300 ? "x".repeat(2000) : `OK ${(n += 1)}`,
        toolCalls: [],
      }),
    });
    const { app, conversationStore, memoryStore } = await setup(provider, 1_000);
    await fill(conversationStore, 100);
    expect((await run(app)).json().data.summarised).toBe(1);
    expect(await conversationStore.listActive("u1")).toHaveLength(KEPT);
    expect(await memoryStore.list("u1")).toHaveLength(n);
  });

  it("does not use up a date on a refused batch", async () => {
    const provider = new FakeLlmProvider({
      reply: (r) => ({
        text: r.userText.length > 300 ? "x".repeat(2000) : r.userText.split("\n").at(-1)!,
        toolCalls: [],
      }),
    });
    const { app, conversationStore, memoryStore } = await setup(provider, 1_000);
    await fill(conversationStore, 100);
    await run(app);
    const rows = await memoryStore.list("u1");
    expect(rows.length).toBeGreaterThan(1);
    // Each summary names its last turn, whose time is its date.
    for (const row of rows)
      expect(row.createdAt).toEqual(new Date(2026, 0, 1, 0, Number(row.fact.split(": m")[1])));
  });

  it("backs off when even the smallest batch is refused", async () => {
    let time = Date.parse("2026-12-24T00:00:00Z");
    const provider = new FakeLlmProvider({
      reply: () => ({ text: "x".repeat(2000), toolCalls: [] }),
    });
    const { app, conversationStore } = await setup(provider, 1_000, { now: () => new Date(time) });
    await fill(conversationStore, 200);
    await run(app);
    const calls = provider.requests.length;
    // Halving down to one message, not one call per remaining batch.
    expect(calls).toBeLessThanOrEqual(10);
    expect(provider.requests.at(-1)!.userText.split("\n")).toHaveLength(1);
    expect(await conversationStore.listActive("u1")).toHaveLength(200);
    time += 23 * 3_600_000;
    await run(app);
    expect(provider.requests).toHaveLength(calls);
    time += 3_600_000;
    await run(app);
    expect(provider.requests).toHaveLength(calls * 2);
  });
});
