import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { InMemoryConversationStore } from "../src/conversation";
import { ProviderEvidenceReadModel } from "../src/evidence/provider-read-model";
import { createHttpProvider, FakeLlmProvider } from "../src/llm";
import { createTemplateReadProvider } from "../src/deployed";
import { TemplateReadService } from "../src/template";
import { ProviderVisionModel } from "../src/wake/provider-vision-model";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});

const CAP = 100;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
const headers = { "x-user-id": "u1" };
const FACTS = { nextStart: 9 };

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const resolveKey = async () => ({
  provider: "anthropic" as const,
  model: "claude-sonnet-5",
  apiKey: "sk-ant-test",
});
const listModels = async () => ["claude-sonnet-5"];

/** A fake Anthropic endpoint that reports `tokens` per reply; nothing leaves the process. */
function model(reply: string, tokens: number) {
  const calls: unknown[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: reply }],
        usage: { input_tokens: tokens - 1, output_tokens: 1 },
      }),
    );
  }) as typeof fetch;
  return { fetchFn, calls };
}

const fault = (id: string, status = "pending_reason", type = "late_start") => ({
  id,
  type,
  status,
  outcome: null,
  points: 3,
  occurredAt: "2026-11-28T08:00:00Z",
  systemCause: null,
});

async function setup(
  o: {
    tokens?: number;
    settings?: Record<string, unknown>;
    faults?: () => Promise<ReturnType<typeof fault>[]>;
    readsOverCap?: number;
  } = {},
) {
  let now = new Date("2026-11-28T10:00:00Z");
  const provider = new FakeLlmProvider({
    reply: () => ({ text: "good day", toolCalls: [], usage: { totalTokens: o.tokens ?? 150 } }),
  });
  const vision = model('{"grade":"pass"}', 150);
  const reading = model('{"kind":"other","text":"x","contentMatches":true}', 150);
  const events: { name: string; payload: unknown }[] = [];
  const conversations = new InMemoryConversationStore();
  const readSettings = async () => ({
    "ai.daily_token_cap": CAP,
    "ai.summary_trigger_messages": 2,
    "ai.recent_messages_kept": 1,
    ...o.settings,
  });
  const app = await createApp(config, {
    provider,
    publish: async (e) => {
      events.push(e);
    },
    readSettings,
    readLocale: async () => null,
    recordThreadEntry: async () => {},
    conversationStore: conversations,
    now: () => now,
    latestFaults: o.faults ?? (async () => [fault("f1")]),
    ...(o.readsOverCap ? { evidenceLimits: { readsOverCapPerFault: o.readsOverCap } } : {}),
    faultSource: {
      get: async () => ({
        id: "f1",
        type: "late_start",
        status: "pending_reason",
        occurredAt: "2026-11-28T08:00:00Z",
      }),
    } as never,
    visionModel: new ProviderVisionModel({ resolveKey, listModels, fetchFn: vision.fetchFn }),
    evidenceModel: new ProviderEvidenceReadModel({
      resolveKey,
      listModels,
      readSettings,
      fetchFn: reading.fetchFn,
    }),
    hasWakePhotoConsent: async () => true,
    hasEvidenceConsent: async () => true,
    keyValidator: { validate: async () => true },
    modelCatalog: { listModels },
    handoverFacts: async () =>
      [
        { id: "time_zone", expected: "UTC", data: [] as { key: string; params: object }[] },
      ] as never,
    providerFor: () => provider,
  });
  apps.push(app);

  const post = async (url: string, payload: object = {}) =>
    (await app.inject({ method: "POST", url, headers, payload })).json();
  return {
    app,
    provider,
    vision,
    reading,
    events,
    conversations,
    setNow: (d: string) => (now = new Date(d)),
    chat: async () => (await post("/chat/message", { text: "hi" })).data.reply.text as string,
    remark: async (facts: object = FACTS) =>
      (await post("/remarks", { screen: "home", facts })).data,
    draft: async () => (await post("/faults/f1/draft-answer")).data,
    challenge: async () => (await post("/wake/challenges")).data,
    photo: async (id: string) => post(`/wake/challenges/${id}/photo`, { imageBase64: JPEG }),
    evidence: async (faultId: string | null = "f1") =>
      post("/evidence/read", {
        ...(faultId === null ? {} : { faultId }),
        faultType: "late_start",
        mimeType: "image/jpeg",
        fileBase64: JPEG,
      }),
    summaries: async () => {
      for (const text of ["one", "two", "three"])
        await conversations.append({ userId: "u1", role: "user", text, at: now });
      return (await post("/jobs/summaries")).data;
    },
  };
}

const isCapReply = (text: string) => text.startsWith("AI has reached its daily token limit");
const capEvents = (events: { name: string }[]) =>
  events.filter((e) => e.name === "ai.token_cap_reached");

describe("over the daily cap", () => {
  it("returns the fixed remark, calls no model and does not cache the refusal", async () => {
    const t = await setup();
    await t.chat(); // 150 used
    const capped = await t.remark();
    expect(capped.source).toBe("fallback");
    expect(t.provider.requests).toHaveLength(1);
    expect(capEvents(t.events)).toHaveLength(1);
    t.setNow("2026-11-29T10:00:00Z");
    expect((await t.remark()).source).toBe("model");
  });

  it("returns the fixed draft template and calls no model", async () => {
    const t = await setup();
    await t.chat();
    const draft = await t.draft();
    expect(draft.draft).not.toBe("good day");
    expect(draft.draft).toContain("late_start");
    expect(t.provider.requests).toHaveLength(1);
  });

  it("summarises nothing and keeps the turns", async () => {
    const t = await setup();
    await t.draft();
    expect(await t.summaries()).toEqual({ summarised: 0 });
    expect(t.provider.requests).toHaveLength(1);
    expect(await t.conversations.listActive("u1")).toHaveLength(3);
    expect(capEvents(t.events)).toHaveLength(1);
  });

  it("offers the wake button instead of a photo", async () => {
    const t = await setup();
    await t.chat();
    expect((await t.challenge()).method).toBe("button");
    expect(t.vision.calls).toHaveLength(0);
  });

  it("still grades the photo of a challenge that is already open", async () => {
    const t = await setup();
    const { challengeId } = await t.challenge();
    await t.chat();
    expect((await t.photo(challengeId)).data.grade).toBe("pass");
  });

  it("still reads an evidence file for an open fault", async () => {
    const t = await setup();
    await t.chat();
    expect((await t.evidence()).ok).toBe(true);
    expect(t.reading.calls).toHaveLength(1);
  });

  it.each([
    ["no fault", []],
    ["only a final fault", [fault("f1", "final")]],
    ["only an open fault of another type", [fault("f1", "pending_reason", "no_face")]],
  ])("makes no paid evidence read with %s", async (_name, faults) => {
    const t = await setup({ faults: async () => faults });
    await t.chat();
    expect(await t.evidence()).toEqual({ ok: false, error: "token_cap" });
    expect(t.reading.calls).toHaveLength(0);
    expect(capEvents(t.events)).toHaveLength(1);
  });

  it("makes no paid evidence read when the faults cannot be asked", async () => {
    const t = await setup({
      faults: async () => {
        throw new Error("rules down");
      },
    });
    await t.chat();
    expect((await t.evidence()).error).toBe("token_cap");
    expect(t.reading.calls).toHaveLength(0);
  });

  it.each([
    ["the default of 5", undefined, 1, 5],
    ["the configured number", 2, 1, 2],
    ["the number for each open fault", 2, 3, 6],
  ])("limits the reads to %s", async (_name, readsOverCap, open, allowed) => {
    const faults = Array.from({ length: open }, (_, i) => fault(`f${i}`, "under_review"));
    const t = await setup({ readsOverCap, faults: async () => faults });
    await t.chat();
    const results = await Promise.all(
      Array.from({ length: allowed + 2 * open }, (_, i) => t.evidence(`f${i % open}`)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(allowed);
    expect(t.reading.calls).toHaveLength(allowed);
  });

  // Newest first, as `rules` lists them.
  const TWO_OPEN = [fault("new"), fault("old", "under_review")];

  it.each([
    ["the older fault", "old", "new"],
    ["the newest fault", "new", "old"],
  ])("charges a read to %s being answered", async (_name, answered, other) => {
    const t = await setup({ readsOverCap: 1, faults: async () => TWO_OPEN });
    await t.chat();
    expect((await t.evidence(answered)).ok).toBe(true);
    // Its one read is used up, and the other fault still has its own.
    expect((await t.evidence(answered)).error).toBe("token_cap");
    expect((await t.evidence(other)).ok).toBe(true);
    expect(t.reading.calls).toHaveLength(2);
  });

  it.each([
    ["no fault id", null, [fault("f1")]],
    ["the id of no fault of the user", "f9", [fault("f1")]],
    ["the id of a final fault", "f1", [fault("f1", "final"), fault("f2")]],
    ["the id of a fault of another type", "f1", [fault("f1", "recorded", "no_face"), fault("f2")]],
  ])("makes no paid evidence read with %s", async (_name, faultId, faults) => {
    const t = await setup({ faults: async () => faults });
    await t.chat();
    expect((await t.evidence(faultId)).error).toBe("token_cap");
    expect(t.reading.calls).toHaveLength(0);
  });

  it("does not use up the reads of a fault while under the cap", async () => {
    const t = await setup({ readsOverCap: 1, settings: { "ai.daily_token_cap": 200 } });
    expect((await t.evidence()).ok).toBe(true); // 150 used
    expect((await t.evidence()).ok).toBe(true); // 300 used
    expect((await t.evidence()).ok).toBe(true);
    expect((await t.evidence()).ok).toBe(false);
  });

  it("counts no tokens for the deployed template reader on the fake provider", async () => {
    const t = await setup();
    const results: unknown[] = [];
    const service = new TemplateReadService({
      provider: createTemplateReadProvider(t.app),
      fetchEmail: async () => ({ sender: "a@b.c", subject: "s", body: "b".repeat(4000) }),
      publish: async (e) => void results.push(e.payload),
    });
    await service.read("u1", { receiptId: "r1", templateFingerprint: "f" });
    expect(results).toHaveLength(1);
    expect(isCapReply(await t.chat())).toBe(false);
  });

  it("counts the tokens of a template read on a paid provider", async () => {
    const t = await setup();
    const paid = { id: "anthropic", complete: t.provider.complete.bind(t.provider) };
    await createTemplateReadProvider(t.app, paid).complete({
      userId: "u1",
      system: "s",
      userText: "u",
      locale: "en",
    });
    expect(isCapReply(await t.chat())).toBe(true);
  });

  it("reads no mail template and reports no fields", async () => {
    const t = await setup();
    await t.chat();
    const results: unknown[] = [];
    const service = new TemplateReadService({
      provider: t.app.meterProvider(t.provider),
      fetchEmail: async () => ({ sender: "a@b.c", subject: "s", body: "b" }),
      publish: async (e) => void results.push(e.payload),
    });
    await service.read("u1", { receiptId: "r1", templateFingerprint: "f" });
    expect(t.provider.requests).toHaveLength(1);
    expect(results).toEqual([{ receiptId: "r1", fields: null, confidence: 0 }]);
  });

  it("does not refuse the handover test", async () => {
    const t = await setup();
    await t.chat();
    await t.app.llmKeys.save("u1", { apiKey: "sk-ant-test-secret-key" });
    await t.app.inject({
      method: "POST",
      url: "/models/switch",
      headers,
      payload: { provider: "anthropic", model: "claude-sonnet-5", role: "primary", apiKey: "k" },
    });
    expect(t.provider.requests.length).toBeGreaterThan(1);
  });
});

describe("every successful call counts towards the day", () => {
  type T = Awaited<ReturnType<typeof setup>>;
  const paths: [string, (t: T) => Promise<unknown>][] = [
    ["a remark", (t) => t.remark()],
    ["a fault draft", (t) => t.draft()],
    ["a summary", (t) => t.summaries()],
    ["a wake photo", async (t) => t.photo((await t.challenge()).challengeId)],
    ["an evidence reading", (t) => t.evidence()],
    [
      "a mail template read",
      (t) =>
        new TemplateReadService({
          provider: t.app.meterProvider(t.provider),
          fetchEmail: async () => ({ sender: "a@b.c", subject: "s", body: "b" }),
          publish: async () => {},
        }).read("u1", { receiptId: "r1", templateFingerprint: "f" }),
    ],
    [
      "a handover test",
      async (t) => {
        await t.app.llmKeys.save("u1", { apiKey: "sk-ant-test-secret-key" });
        await t.app.inject({
          method: "POST",
          url: "/models/switch",
          headers,
          payload: {
            provider: "anthropic",
            model: "claude-sonnet-5",
            role: "primary",
            apiKey: "k",
          },
        });
      },
    ],
  ];
  it.each(paths)("counts %s", async (_name, run) => {
    const t = await setup();
    await run(t);
    expect(isCapReply(await t.chat())).toBe(true);
  });
});

describe("provider-reported usage", () => {
  it.each([
    ["anthropic", { usage: { input_tokens: 7, output_tokens: 5 } }],
    ["openai", { usage: { total_tokens: 12 } }],
    ["openrouter", { usage: { total_tokens: 12 } }],
    ["google", { usageMetadata: { totalTokenCount: 12 } }],
  ])("is read from a %s reply", async (provider, body) => {
    const fetchFn = (async () => new Response(JSON.stringify(body))) as typeof fetch;
    const response = await createHttpProvider(
      { provider, model: "m", apiKey: "k" },
      fetchFn,
    ).complete({ system: "s", userText: "u", locale: "en" });
    expect(response.usage).toEqual({ totalTokens: 12 });
  });
});
