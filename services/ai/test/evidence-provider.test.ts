import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import {
  createEvidenceProductionDeps,
  EvidenceReadService,
  ProviderEvidenceReadModel,
} from "../src/evidence";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("x")]);
const FACTS = {
  kind: "calendar",
  startAt: "2026-12-01T07:30:00+07:00",
  endAt: "2026-12-01T09:00:00+07:00",
  timeText: "07:30-09:00",
  timeSource: "content",
  text: "Team meeting 07:30-09:00",
  contentMatches: true,
};

type Call = { url: string; init: RequestInit; body: Record<string, any> };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const reply = (provider: string, text: string) =>
  provider === "anthropic"
    ? { content: [{ type: "text", text }] }
    : provider === "google"
      ? { candidates: [{ content: { parts: [{ text }] } }] }
      : { choices: [{ message: { content: text } }] };

function model(
  provider: "anthropic" | "openai" | "google" | "openrouter" | "other",
  models: string[],
  text = JSON.stringify(FACTS),
  status = 200,
) {
  const calls: Call[] = [];
  const read = new ProviderEvidenceReadModel({
    resolveKey: async () => ({ provider, model: models[0] ?? "unknown", apiKey: "secret-key" }),
    listModels: async () => models,
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh" }),
    now: () => new Date("2026-12-22T00:00:00.000Z"),
    fetchFn: (async (url: string, init: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(String(init.body)) });
      return json(status, reply(provider, text));
    }) as typeof fetch,
  });
  const run = (mimeType = "image/png") =>
    read.read({ userId: "u1", file: Buffer.from(PNG), mimeType, faultType: "late_start" });
  return { run, calls };
}

describe("ProviderEvidenceReadModel", () => {
  it.each([
    ["anthropic", "claude-sonnet-5", "https://api.anthropic.com/v1/messages", "x-api-key"],
    ["openai", "gpt-4o", "https://api.openai.com/v1/chat/completions", "authorization"],
    [
      "google",
      "gemini-2.5-pro",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
      "x-goog-api-key",
    ],
    [
      "openrouter",
      "anthropic/claude-sonnet-5",
      "https://openrouter.ai/api/v1/chat/completions",
      "authorization",
    ],
  ] as const)("sends the file to the %s vision model", async (provider, id, url, header) => {
    for (const mimeType of ["image/png", "application/pdf"]) {
      const t = model(provider, ["text-embedding-3", id]);
      expect(await t.run(mimeType)).toEqual(FACTS);
      const [call] = t.calls;
      expect(call!.url).toBe(url);
      expect(call!.init.redirect).toBe("error");
      expect((call!.init.headers as Record<string, string>)[header]).toContain("secret-key");
      const sent = JSON.stringify(call!.body);
      expect(call!.url + sent).not.toContain("secret-key");
      expect(sent).toContain(PNG.toString("base64"));
      expect(sent).toContain(mimeType);
      expect(sent).toContain("Asia/Ho_Chi_Minh");
      expect(sent).toContain("2026-12-22");
      expect(sent).toMatch(/untrusted/);
      expect(sent).not.toContain('"tools"');
    }
  });

  // A transcript of a long document would pass the reply limit and be cut into unreadable JSON.
  it("asks for the dated lines only and leaves room for the reply", async () => {
    const t = model("anthropic", ["claude-sonnet-5"]);
    await t.run("application/pdf");
    const { system, max_tokens } = t.calls[0]!.body;
    expect(system).toMatch(/only the lines/);
    expect(system).toMatch(/never the whole document/);
    expect(max_tokens).toBeGreaterThanOrEqual(4_000);
  });

  it("never lets the model claim a time from file metadata", async () => {
    const t = model("openai", ["gpt-4o"], JSON.stringify({ ...FACTS, timeSource: "metadata" }));
    expect(await t.run()).toMatchObject({ timeSource: "content" });
  });

  it("takes JSON from a fenced reply and drops a time without an offset", async () => {
    const body = { ...FACTS, startAt: "2026-12-01T07:30:00" };
    const t = model("anthropic", ["claude-sonnet-5"], "```json\n" + JSON.stringify(body) + "\n```");
    expect(await t.run()).toMatchObject({ startAt: null, endAt: FACTS.endAt });
  });

  it("reads nothing from a reply without JSON", async () => {
    expect(await model("openai", ["gpt-4o"], "I cannot tell.").run()).toBeNull();
  });

  it("fails without sending anything when no model can read the file", async () => {
    for (const [provider, models, mime] of [
      ["openai", ["text-embedding-3"], "image/png"],
      ["other", ["llama"], "image/png"],
      ["openai", ["gpt-4o"], "text/html"],
    ] as const) {
      const t = model(provider, [...models]);
      await expect(t.run(mime)).rejects.toThrow();
      expect(t.calls).toEqual([]);
    }
  });

  it("fails on an error status without quoting the key or the body", async () => {
    const t = model("openai", ["gpt-4o"], "secret file text", 401);
    const error = await t.run().catch((e: Error) => e);
    expect((error as Error).message).not.toMatch(/secret/);
    expect((error as Error).message).toContain("401");
  });
});

// The provider bills a call that returned nothing, so it counts towards the daily cap.
it("counts the tokens of a call that answered with no text", async () => {
  const used: number[] = [];
  const service = new EvidenceReadService({
    model: new ProviderEvidenceReadModel({
      resolveKey: async () => ({ provider: "anthropic", model: "claude-sonnet-5", apiKey: "k" }),
      listModels: async () => [],
      readSettings: async () => ({}),
      fetchFn: (async () =>
        json(200, { content: [], usage: { input_tokens: 900, output_tokens: 4 } })) as typeof fetch,
    }),
    hasConsent: async () => true,
    recordUsage: async (_user, tokens) => void used.push(tokens),
  });
  await expect(service.read("u1", Buffer.from(PNG), "image/png", "late_start")).rejects.toThrow(
    "reading_failed",
  );
  expect(used).toEqual([904]);
});

describe("the deployed evidence route", () => {
  type Failure = {
    key?: boolean;
    apiKey?: string;
    provider?: number;
    /** The provider's answer in place of a good reading. */
    body?: unknown;
    models?: string[];
    timeout?: boolean;
  };
  async function deployed(granted: boolean | "down", failure: Failure = {}) {
    const sent: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      sent.push(String(url));
      if (String(url).startsWith("http://identity:4001/consents/evidence/check")) {
        if (granted === "down") throw new Error("ECONNREFUSED");
        expect((init!.headers as Record<string, string>)["x-user-id"]).toBe("u1");
        return json(200, { ok: true, data: { kind: "evidence", granted } });
      }
      // What `AbortSignal.timeout` rejects a fetch with.
      if (failure.timeout) throw new DOMException("aborted due to timeout", "TimeoutError");
      const good = reply("anthropic", JSON.stringify(FACTS));
      return json(failure.provider ?? 200, "body" in failure ? failure.body : good);
    }) as typeof fetch;
    const app = await createApp(config, {
      readSettings: async () => ({}),
      modelCatalog: { listModels: async () => failure.models ?? ["claude-sonnet-5"] },
      publish: async () => {},
      ...createEvidenceProductionDeps({
        identityUrl: "http://identity:4001",
        readSettings: async () => ({}),
        keys: () => app.llmKeys,
        fetchFn,
      }),
    });
    if (failure.key !== false)
      await app.llmKeys.save("u1", { apiKey: failure.apiKey ?? "sk-ant-test" });
    const read = (user = "u1") =>
      app.inject({
        method: "POST",
        url: "/evidence/read",
        headers: { "x-user-id": user },
        payload: {
          faultType: "late_start",
          mimeType: "image/png",
          fileBase64: PNG.toString("base64"),
        },
      });
    return { read, sent, app };
  }

  it("reads with the user's own key when the consent is given", async () => {
    const t = await deployed(true);
    const res = await t.read();
    expect(res.json().data.facts).toMatchObject({
      kind: "calendar",
      startAt: "2026-12-01T00:30:00.000Z",
    });
    expect(t.sent.at(-1)).toBe("https://api.anthropic.com/v1/messages");
  });

  it.each([false, "down"] as const)("sends nothing when the consent is %s", async (granted) => {
    const t = await deployed(granted);
    const res = await t.read();
    expect(res.statusCode).toBe(403);
    // Only a clear no is reported as a missing consent; `rules` sends the user to the consent.
    expect(res.json().error).toBe(granted === false ? "consent_required" : "consent_unchecked");
    expect(t.sent.filter((u) => u.includes("anthropic"))).toEqual([]);
  });

  it.each([
    { name: "no key", key: false, status: 409, error: "key_unusable" },
    { name: "a refused key", provider: 401, status: 409, error: "key_unusable" },
    { name: "a forbidden key", provider: 403, status: 409, error: "key_unusable" },
    {
      name: "no model that reads files",
      models: ["text-embedding-3"],
      status: 409,
      error: "key_unusable",
    },
    { name: "a provider error", provider: 500, status: 502, error: "reading_failed" },
    { name: "a rate limit", provider: 429, status: 502, error: "reading_failed" },
    { name: "a provider timeout", timeout: true, status: 504, error: "reading_timeout" },
  ])("says why it could not read on $name", async ({ status, error, ...failure }) => {
    const t = await deployed(true, failure);
    const res = await t.read();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ ok: false, error });
  });

  // Google's error shape: the status alone does not tell a bad key from a bad request.
  const googleError = (reason?: string) => ({
    error: {
      code: 400,
      message: "API key not valid. Please pass a valid API key.",
      status: "INVALID_ARGUMENT",
      details: reason && [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason,
          domain: "googleapis.com",
          metadata: { service: "generativelanguage.googleapis.com" },
        },
        { "@type": "type.googleapis.com/google.rpc.LocalizedMessage", locale: "en-US" },
      ],
    },
  });
  const google = { apiKey: "AIza-test-key", models: ["gemini-2.5-pro"] };

  it.each([
    { name: "an invalid key", body: googleError("API_KEY_INVALID"), error: "key_unusable" },
    { name: "another reason", body: googleError("SOMETHING_ELSE"), error: "reading_failed" },
    { name: "no reason", body: googleError(), error: "reading_failed" },
    { name: "no error object", body: null, error: "reading_failed" },
  ])("tells a Google 400 with $name apart", async ({ body, error }) => {
    const t = await deployed(true, { ...google, provider: 400, body });
    const res = await t.read();
    expect(res.statusCode).toBe(error === "key_unusable" ? 409 : 502);
    expect(res.json()).toEqual({ ok: false, error });
  });

  it.each([
    { name: "no Google candidate", ...google, body: {} },
    {
      name: "a Google candidate without parts",
      ...google,
      body: { candidates: [{ finishReason: "MAX_TOKENS" }] },
    },
    { name: "an empty Anthropic reply", body: { content: [] } },
    { name: "blank text", body: reply("anthropic", " \n") },
    {
      name: "a null OpenAI content",
      apiKey: "sk-test-openai",
      models: ["gpt-4o"],
      body: { choices: [{ message: { content: null } }] },
    },
  ])("reports a failed read, not an unreadable file, on $name", async ({ name: _, ...answer }) => {
    const t = await deployed(true, answer);
    const res = await t.read();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ ok: false, error: "reading_failed" });
  });

  it("accepts a file of the largest evidence size", async () => {
    const t = await deployed(true);
    const file = Buffer.alloc(10 * 1024 * 1024, 1);
    const res = await t.app.inject({
      method: "POST",
      url: "/evidence/read",
      headers: { "x-user-id": "u1" },
      payload: {
        faultType: "late_start",
        mimeType: "image/png",
        fileBase64: file.toString("base64"),
      },
    });
    expect(res.statusCode).toBe(200);
  });
});
