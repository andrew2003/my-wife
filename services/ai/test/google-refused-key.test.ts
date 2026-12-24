/**
 * A Google invalid key (400, reason `API_KEY_INVALID`) is a refused key in chat and wake photo
 * calls, not a provider outage (#1643).
 */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createDeployedApp } from "../src/deployed";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});

const API_KEY = "AIza-test-secret-key";
const NOW = new Date("2026-12-23T23:00:00.000Z");
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");
const H = { "x-user-id": "u1" };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const googleError = (reason?: string) => ({
  error: {
    code: 400,
    status: "INVALID_ARGUMENT",
    details: reason && [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }],
  },
});

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function deployed(status: number, body: unknown) {
  const calls: string[] = [];
  const events: { name: string; payload: unknown }[] = [];
  const app = await createDeployedApp(config, {
    identityUrl: "http://identity:4001",
    fetchFn: (async (url: string) => {
      if (String(url).endsWith("/consents/wake_photo/check"))
        return json(200, { ok: true, data: { granted: true } });
      if (!String(url).startsWith("https://")) return json(200, { ok: true, data: {} });
      calls.push(String(url));
      return json(status, body);
    }) as typeof fetch,
    now: () => NOW,
    nats: {
      subscribe: () => ({ unsubscribe: () => {}, async *[Symbol.asyncIterator]() {} }),
      publish: () => {},
    } as never,
    readSettings: async () => ({ "ai.fallback_after_failures": 1 }),
    readLocale: async () => null,
    recordThreadEntry: async () => {},
    publish: async (e) => void events.push(e),
    modelCatalog: { listModels: async () => ["gemini-2.5-pro"] },
  });
  apps.push(app);
  await app.llmKeys.save("u1", { apiKey: API_KEY });
  const chat = () =>
    app.inject({ method: "POST", url: "/chat/message", headers: H, payload: { text: "hi" } });
  const degraded = async () =>
    (await app.inject({ method: "GET", url: "/status/degraded", headers: H })).json().data;
  const gradePhoto = async () => {
    const challenge = await app.inject({
      method: "POST",
      url: "/wake/challenges",
      headers: H,
      payload: {},
    });
    return app.inject({
      method: "POST",
      url: `/wake/challenges/${challenge.json().data.challengeId}/photo`,
      headers: H,
      payload: { imageBase64: PHOTO },
    });
  };
  return { app, calls, events, chat, degraded, gradePhoto };
}

describe("a chat call with a Google key", () => {
  it("reports an invalid key as a refused key, without a retry", async () => {
    const t = await deployed(400, googleError("API_KEY_INVALID"));
    await t.chat();
    expect(await t.degraded()).toEqual({ degraded: true, reason: "key_invalid" });
    expect(t.events).toContainEqual({
      name: "ai.degraded_entered",
      payload: { reason: "key_invalid" },
    });
    // the key has one model, so there is one call and it is not repeated
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toContain("generativelanguage.googleapis.com");
  });

  it.each([
    ["another reason", googleError("SOMETHING_ELSE")],
    ["no reason", googleError()],
    ["no error object", null],
  ])("keeps a Google 400 with %s as a provider failure", async (_name, body) => {
    const t = await deployed(400, body);
    await t.chat();
    expect(await t.degraded()).toEqual({ degraded: true, reason: "provider_down" });
  });
});

describe("a wake photo call", () => {
  it.each([
    ["a Google invalid key", 400, googleError("API_KEY_INVALID")],
    ["a 401", 401, null],
    ["a 403", 403, null],
  ])("answers key_unusable on %s and grades nothing", async (_name, status, body) => {
    const t = await deployed(status, body);
    const res = await t.gradePhoto();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, error: "key_unusable" });
    expect(res.body).not.toContain(API_KEY);
    expect(t.events.map((e) => e.name)).not.toContain("ai.photo_graded");
  });

  it.each([
    ["a Google 400 for another reason", 400, googleError("SOMETHING_ELSE")],
    ["a provider error", 503, null],
  ])("still answers grading_failed on %s", async (_name, status, body) => {
    const t = await deployed(status, body);
    const res = await t.gradePhoto();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ ok: false, error: "grading_failed" });
  });
});
