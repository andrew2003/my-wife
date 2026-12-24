import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createDeployedApp } from "../src/deployed";
import type { ResolvedKey } from "../src/keys/key-service";
import { createHttpEmbedder, type Embedder } from "../src/memory";
import { InMemoryMemoryStore, MemoryService } from "../src/memory";

const NOW = new Date("2026-12-25T03:00:00.000Z");
const day = (n: number) => new Date(Date.UTC(2026, 10, n));

/** Meaning stands in for a real model: words of one topic share an axis, with no shared spelling. */
const TOPICS = [/sleep|insomnia|awake/i, /rice|lunch/i, /rent|landlord/i];
const vectorOf = (text: string) => [...TOPICS.map((t) => (t.test(text) ? 1 : 0)), 0.01];

function fakeEmbedder(fail = false) {
  const batches: string[][] = [];
  const embedder: Embedder = {
    forUser: async () => ({
      model: "test/topics",
      embed: async (texts) => {
        batches.push([...texts]);
        if (fail) throw new Error("down");
        return { vectors: texts.map(vectorOf) };
      },
    }),
  };
  return { embedder, batches };
}

const OLD = "The user lies awake at night and cannot sleep before the exam.";
const newer = (i: number) => `Talked about lunch and rice, part ${i}.`;

async function summaries(store: InMemoryMemoryStore, count = 8, userId = "u1") {
  await store.add({ userId, fact: OLD, source: "summary", createdAt: day(1) });
  for (let i = 1; i < count; i++)
    await store.add({ userId, fact: newer(i), source: "summary", createdAt: day(1 + i) });
}

function service(store: InMemoryMemoryStore, embedder?: Embedder, warnings: unknown[] = []) {
  return new MemoryService({
    store,
    embedder,
    publish: async () => {},
    topK: async () => 3,
    maxFactLength: 300,
    maxPerTurn: 3,
    warn: (fields) => void warnings.push(fields),
  });
}

describe("summary recall", () => {
  it("retrieves an older summary that relates to the message by meaning", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store);
    const found = await service(store, fakeEmbedder().embedder).recallSummaries(
      "u1",
      "my insomnia is back",
    );
    expect(found).toHaveLength(3);
    expect(found).toContain(OLD);
  });

  it("embeds summaries stored without a vector once", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store);
    const fake = fakeEmbedder();
    const memory = service(store, fake.embedder);
    await memory.recallSummaries("u1", "insomnia");
    await memory.recallSummaries("u1", "rent");
    expect(fake.batches.map((b) => b.length)).toEqual([9, 1]);
  });

  it("asks for no embedding when every summary fits the limit", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store, 3);
    const fake = fakeEmbedder();
    expect(await service(store, fake.embedder).recallSummaries("u1", "insomnia")).toHaveLength(3);
    expect(fake.batches).toEqual([]);
  });

  it("matches words when the provider has no embeddings", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store);
    for (const embedder of [undefined, { forUser: async () => null }]) {
      const found = await service(store, embedder).recallSummaries("u1", "the exam is tomorrow");
      expect(found).toContain(OLD);
      expect(found).toHaveLength(3);
    }
  });

  it("matches Vietnamese words with or without composed marks", async () => {
    const store = new InMemoryMemoryStore();
    const old = "Người dùng kể về chuyện mất ngủ trước kỳ thi.";
    await store.add({ userId: "u1", fact: old, source: "summary", createdAt: day(1) });
    for (let i = 2; i < 8; i++)
      await store.add({
        userId: "u1",
        fact: `Người dùng nói về bữa trưa ${i}.`,
        source: "summary",
        createdAt: day(i),
      });
    const query = "mất ngủ quá".normalize("NFD");
    expect(await service(store).recallSummaries("u1", query)).toContain(old);
  });

  it("falls back to words when the embedding call fails, without logging content", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store);
    const warnings: unknown[] = [];
    const memory = service(store, fakeEmbedder(true).embedder, warnings);
    expect(await memory.recallSummaries("u1", "exam")).toContain(OLD);
    expect(JSON.stringify(warnings)).not.toMatch(/exam|awake/);
  });

  it("keeps the newest first when nothing relates", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store);
    expect(await service(store).recallSummaries("u1", "zzz")).toEqual([
      newer(7),
      newer(6),
      newer(5),
    ]);
  });

  it("matches words until a large backlog is embedded, then ranks by meaning", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store, 150);
    const fake = fakeEmbedder();
    const memory = service(store, fake.embedder);
    expect(await memory.recallSummaries("u1", "the exam")).toContain(OLD);
    expect(await memory.recallSummaries("u1", "insomnia")).toContain(OLD);
    expect(fake.batches.every((b) => b.length <= 100)).toBe(true);
    expect(fake.batches.flat().filter((t) => t === OLD)).toHaveLength(1);
  });

  it("never ranks another user's summaries", async () => {
    const store = new InMemoryMemoryStore();
    await summaries(store);
    await summaries(store, 8, "u2");
    await store.saveEmbeddings("u2", "test/topics", [{ memoryId: "nope", vector: [1, 0, 0, 0] }]);
    const memory = service(store, fakeEmbedder().embedder);
    expect(await memory.recallSummaries("u1", "insomnia")).toHaveLength(3);
  });
});

describe("embeddings of the user's own provider", () => {
  const recorded = () => {
    const calls: { url: string; body: any; headers: Record<string, string> }[] = [];
    const fetchFn = (reply: unknown) =>
      (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          body: JSON.parse(String(init.body)),
          headers: init.headers as Record<string, string>,
        });
        return new Response(JSON.stringify(reply));
      }) as unknown as typeof fetch;
    return { calls, fetchFn };
  };
  const embedder = (provider: ResolvedKey["provider"], fetchFn: typeof fetch) =>
    createHttpEmbedder({
      resolveKey: async () => ({ provider, model: "chat-model", apiKey: "secret-key" }),
      fetchFn,
    }).forUser("u1");

  it("calls OpenAI with the user's key", async () => {
    const t = recorded();
    const e = await embedder(
      "openai",
      t.fetchFn({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
        usage: { total_tokens: 9 },
      }),
    );
    expect(await e!.embed(["a", "b"])).toEqual({
      vectors: [
        [1, 0],
        [0, 1],
      ],
      totalTokens: 9,
    });
    expect(t.calls[0]!.url).toBe("https://api.openai.com/v1/embeddings");
    expect(t.calls[0]!.headers.authorization).toBe("Bearer secret-key");
    expect(t.calls[0]!.body.input).toEqual(["a", "b"]);
  });

  it("calls Google with the user's key", async () => {
    const t = recorded();
    const e = await embedder("google", t.fetchFn({ embeddings: [{ values: [1, 2] }] }));
    expect(await e!.embed(["a"])).toEqual({ vectors: [[1, 2]] });
    expect(t.calls[0]!.url).toContain("generativelanguage.googleapis.com");
    expect(t.calls[0]!.url).toContain(":batchEmbedContents");
    expect(t.calls[0]!.headers["x-goog-api-key"]).toBe("secret-key");
  });

  it("refuses a reply that does not have one vector per text", async () => {
    const t = recorded();
    const e = await embedder("openai", t.fetchFn({ data: [] }));
    await expect(e!.embed(["a"])).rejects.toThrow("embedding_reply_invalid");
  });

  it("offers none for providers without their own embeddings, or without a key", async () => {
    const t = recorded();
    for (const provider of ["anthropic", "openrouter", "other"] as const)
      expect(await embedder(provider, t.fetchFn({}))).toBeNull();
    const none = createHttpEmbedder({ resolveKey: async () => null });
    expect(await none.forUser("u1")).toBeNull();
  });
});

describe("recall in the deployed chat", () => {
  const config = loadConfig({
    SESSION_SECRET: "x".repeat(32),
    LOG_LEVEL: "silent",
    UI_LANGUAGE: "en",
    SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  const apps: { close: () => Promise<unknown> }[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  async function deployed(apiKey: string, settings: Record<string, unknown> = {}) {
    const calls: { url: string; body: any }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url: String(url), body });
      const reply = String(url).endsWith("/embeddings")
        ? {
            data: body.input.map((text: string, index: number) => ({
              index,
              embedding: vectorOf(text),
            })),
            usage: { total_tokens: 1000 },
          }
        : { choices: [{ message: { content: "ok" } }], content: [{ type: "text", text: "ok" }] };
      return new Response(JSON.stringify(reply));
    }) as unknown as typeof fetch;
    const store = new InMemoryMemoryStore();
    await summaries(store);
    const app = await createDeployedApp(config, {
      identityUrl: "http://identity:4001",
      fetchFn,
      now: () => NOW,
      nats: {
        subscribe: () => ({ unsubscribe: () => {}, async *[Symbol.asyncIterator]() {} }),
        publish: () => {},
      } as never,
      memoryStore: store,
      readSettings: async () => ({ "ai.memory_retrieval_top_k": 3, ...settings }),
      readLocale: async () => null,
      recordThreadEntry: async () => {},
      modelCatalog: { listModels: async () => ["gpt-5", "claude-sonnet-5"] },
    });
    apps.push(app);
    await app.llmKeys.save("u1", { apiKey });
    const chat = async (text: string) =>
      (
        await app.inject({
          method: "POST",
          url: "/chat/message",
          headers: { "x-user-id": "u1" },
          payload: { text },
        })
      ).json().data.reply.text as string;
    const embeds = () => calls.filter((c) => c.url.endsWith("/embeddings"));
    const prompt = () => JSON.stringify(calls.filter((c) => !c.url.endsWith("/embeddings")).at(-1));
    return { chat, embeds, prompt };
  }

  it("puts the related older summary into the prompt", async () => {
    const t = await deployed("sk-proj-test-openai-key");
    await t.chat("my insomnia is back");
    expect(t.embeds()).toHaveLength(1);
    expect(t.prompt()).toContain(OLD);
  });

  it("sends nothing to an embeddings endpoint for a key without one", async () => {
    const t = await deployed("sk-ant-test-secret-key");
    await t.chat("the exam again");
    expect(t.embeds()).toEqual([]);
    expect(t.prompt()).toContain(OLD);
  });

  it("counts embedding tokens towards the daily cap", async () => {
    const t = await deployed("sk-proj-test-openai-key", { "ai.daily_token_cap": 1000 });
    expect(await t.chat("insomnia")).toBe("ok");
    expect(await t.chat("insomnia")).not.toBe("ok");
    expect(t.embeds()).toHaveLength(1);
  });
});
