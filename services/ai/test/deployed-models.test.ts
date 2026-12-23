import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createDeployedApp } from "../src/deployed";
import { createHttpProvider } from "../src/llm";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});

const API_KEY = "sk-ant-test-secret-key";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fail-photo")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("png-photo")]);

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const anthropic = (text: string) => json(200, { content: [{ type: "text", text }] });

type ModelCall = { url: string; init: RequestInit; body: Record<string, any> };

/** Identity and the model provider behind one `fetch`; nothing leaves the process. */
function world(
  o: { consent?: boolean | "down"; model?: (call: ModelCall, n: number) => Response } = {},
) {
  const calls: ModelCall[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    if (String(url).startsWith("http://identity:4001/consents/")) {
      if (o.consent === "down") throw new Error("ECONNREFUSED");
      return json(200, { ok: true, data: { granted: o.consent ?? true } });
    }
    const call = { url: String(url), init, body: JSON.parse(String(init.body)) };
    calls.push(call);
    return o.model ? o.model(call, calls.length) : anthropic("Hello from your model");
  }) as typeof fetch;
  return { fetchFn, calls };
}

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  vi.unstubAllGlobals();
});

async function deployed(
  o: Parameters<typeof world>[0] & { key?: boolean; models?: string[] } = {},
) {
  const w = world(o);
  const events: { name: string; data: string }[] = [];
  const app = await createDeployedApp(config, {
    identityUrl: "http://identity:4001",
    fetchFn: w.fetchFn,
    nats: {
      subscribe: () => ({
        unsubscribe: () => {},
        async *[Symbol.asyncIterator]() {},
      }),
      publish: (name: string, data: string) => void events.push({ name, data }),
    } as never,
    readSettings: async () => ({}),
    recordThreadEntry: async () => {},
    readLocale: async () => null,
    modelCatalog: { listModels: async () => o.models ?? ["claude-haiku-5", "claude-sonnet-5"] },
  });
  apps.push(app);
  if (o.key !== false) await app.llmKeys.save("u1", { apiKey: API_KEY });
  const chat = (text = "good morning") =>
    app.inject({
      method: "POST",
      url: "/chat/message",
      headers: { "x-user-id": "u1" },
      payload: { text },
    });
  const challenge = () =>
    app.inject({
      method: "POST",
      url: "/wake/challenges",
      headers: { "x-user-id": "u1" },
      payload: {},
    });
  const photo = (id: string, bytes: Buffer) =>
    app.inject({
      method: "POST",
      url: `/wake/challenges/${id}/photo`,
      headers: { "x-user-id": "u1" },
      payload: { imageBase64: bytes.toString("base64") },
    });
  const photoOf = async (bytes: Buffer) =>
    photo((await challenge()).json().data.challengeId, bytes);
  return { app, ...w, events, chat, challenge, photo, photoOf };
}

describe("chat in the deployed service", () => {
  it("is answered by the user's selected model", async () => {
    const t = await deployed();
    const res = await t.chat();
    expect(res.json().data.reply.text).toBe("Hello from your model");
    expect(t.calls).toHaveLength(1);
    const [call] = t.calls;
    expect(call!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(call!.body.model).toBe("claude-sonnet-5");
    expect(call!.body.messages).toEqual([{ role: "user", content: "good morning" }]);
    expect((call!.init.headers as Record<string, string>)["x-api-key"]).toBe(API_KEY);
    expect(call!.init.redirect).toBe("error");
    expect(call!.init.signal).toBeInstanceOf(AbortSignal);
    expect(call!.url + JSON.stringify(call!.body) + res.body).not.toContain(API_KEY);
  });

  it("follows the model the user switched to", async () => {
    const t = await deployed();
    await t.app.llmKeys.saveChosen("u1", {
      provider: "anthropic",
      model: "claude-haiku-5",
      role: "primary",
      apiKey: API_KEY,
    });
    await t.chat();
    expect(t.calls[0]!.body.model).toBe("claude-haiku-5");
  });

  it("calls no provider and never echoes the user without a key", async () => {
    const t = await deployed({ key: false });
    const res = await t.chat("echo me");
    expect(res.json().data.degraded).toBe(true);
    expect(res.json().data.reply.text).not.toBe("echo me");
    expect(t.calls).toEqual([]);
  });
});

describe("outbound model calls", () => {
  const target = { provider: "anthropic", model: "m", apiKey: API_KEY };
  const ask = (fetchFn: typeof fetch, timeoutMs?: number) =>
    createHttpProvider(target, fetchFn, { timeoutMs, backoffMs: 1 }).complete({
      system: "s",
      userText: "u",
      locale: "en",
    });

  it("retries once after a temporary error", async () => {
    const w = world({ model: (_c, n) => (n === 1 ? json(529, {}) : anthropic("ok")) });
    const post = ((url, init) => w.fetchFn(url, { ...init, body: "{}" })) as typeof fetch;
    expect((await ask(post)).text).toBe("ok");
    expect(w.calls).toHaveLength(2);
  });

  it.each([
    [503, 2, "provider_down"],
    [401, 1, "key_invalid"],
    [402, 1, "no_credit"],
    [400, 1, "provider_down"],
  ])("gives up on status %i after %i call(s)", async (status, count, reason) => {
    const fetchFn = vi.fn(async () => json(status, { error: "quoted secret" }));
    const error = await ask(fetchFn as unknown as typeof fetch).catch((e) => e);
    expect(error.reason).toBe(reason);
    expect(error.message).not.toMatch(/secret/);
    expect(fetchFn).toHaveBeenCalledTimes(count);
  });

  it("stops at the time limit", async () => {
    const fetchFn = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    await expect(ask(fetchFn as unknown as typeof fetch, 20)).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("wake photo grading in the deployed service", () => {
  const grade = (value: string) => () => anthropic(JSON.stringify({ grade: value }));

  it.each([
    ["image/jpeg", JPEG, "fail"],
    ["image/png", PNG, "pass"],
  ])("is done by the user's vision model (%s)", async (mimeType, bytes, value) => {
    const t = await deployed({ model: grade(value) });
    const res = await t.photoOf(bytes);
    expect(res.json().data.grade).toBe(value);
    expect(t.calls).toHaveLength(1);
    const [call] = t.calls;
    expect(call!.body.model).toBe("claude-sonnet-5");
    expect(call!.body.messages[0].content[0].source).toEqual({
      type: "base64",
      media_type: mimeType,
      data: bytes.toString("base64"),
    });
    expect(call!.init.redirect).toBe("error");
    expect(call!.body.system).toMatch(/untrusted/);
    expect(call!.body.tools).toBeUndefined();
    expect(t.events.map((e) => e.name)).toEqual(["ai.photo_graded"]);
    expect(t.events[0]!.data).not.toContain(bytes.toString("base64"));
  });

  it("tells the model what the photo must show", async () => {
    const t = await deployed({ model: grade("pass") });
    const challenge = (await t.challenge()).json().data;
    await t.photo(challenge.challengeId, JPEG);
    expect(JSON.stringify(t.calls[0]!.body)).toContain(challenge.text);
  });

  it.each(["I cannot tell.", '{"grade":"excellent"}'])(
    "asks for another photo when the model answers %s",
    async (text) => {
      const t = await deployed({ model: () => anthropic(text) });
      expect((await t.photoOf(JPEG)).json().data).toMatchObject({
        grade: "unclear",
        next: "retake",
      });
    },
  );

  it("grades nothing when the provider fails", async () => {
    const t = await deployed({ model: () => json(401, {}) });
    expect((await t.photoOf(JPEG)).statusCode).toBe(502);
    expect(t.events).toEqual([]);
  });

  it("sends nothing that is not an image", async () => {
    const t = await deployed();
    expect((await t.photoOf(Buffer.from("not an image"))).statusCode).toBe(502);
    expect(t.calls).toEqual([]);
  });

  it.each([false, "down"] as const)("sends nothing when the consent is %s", async (consent) => {
    const t = await deployed({ consent });
    expect((await t.challenge()).statusCode).toBe(403);
    expect(t.calls).toEqual([]);
  });

  it.each([
    ["no key", { key: false }],
    ["no vision model", { models: ["text-embedding-3"] }],
  ])("offers the button instead of a photo with %s", async (_name, o) => {
    const t = await deployed(o);
    expect((await t.challenge()).json().data.method).toBe("button");
    expect(t.calls).toEqual([]);
  });
});

describe("consent when none is wired", () => {
  it.each([false, "down"] as const)(
    "asks identity and refuses when the answer is %s",
    async (consent) => {
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        asked.push(new URL(url).pathname);
        if (consent === "down") throw new Error("ECONNREFUSED");
        return json(200, { ok: true, data: { granted: false } });
      });
      const app = await createApp(config, { readSettings: async () => ({}) });
      apps.push(app);
      const post = (url: string, payload: object) =>
        app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });
      expect((await post("/wake/challenges", {})).statusCode).toBe(403);
      const evidence = await post("/evidence/read", {
        faultType: "late_start",
        mimeType: "image/png",
        fileBase64: PNG.toString("base64"),
      });
      expect(evidence.statusCode).toBe(403);
      expect(asked).toEqual(["/consents/wake_photo/check", "/consents/evidence/check"]);
    },
  );
});
