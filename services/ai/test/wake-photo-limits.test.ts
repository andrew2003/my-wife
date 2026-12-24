import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { FakeVisionModel, ProviderVisionModel, type VisionModel } from "../src/wake";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});
const NOW = new Date("2026-11-26T23:00:00.000Z");
const MIB = 1024 * 1024;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

async function setup(vision: VisionModel = new FakeVisionModel(), wakePhotoWaitMs = 2000) {
  const clock = { now: NOW };
  const app = await createApp(config, {
    readSettings: async () => ({}),
    visionModel: vision,
    wakePhotoWaitMs,
    hasWakePhotoConsent: async () => true,
    now: () => clock.now,
    publish: async () => {},
  });
  const res = await app.inject({
    method: "POST",
    url: "/wake/challenges",
    headers: { "x-user-id": "u1" },
    payload: {},
  });
  return { app, clock, id: res.json().data.challengeId as string };
}
type App = Awaited<ReturnType<typeof setup>>["app"];
const send = (app: App, id: string, payload: Record<string, unknown>) =>
  app.inject({
    method: "POST",
    url: `/wake/challenges/${id}/photo`,
    headers: { "x-user-id": "u1" },
    payload,
  });
const imageBase64 = Buffer.from("photo").toString("base64");

describe("large wake photos", () => {
  it.each([8, 10])("grades a photo of %i MiB", async (size) => {
    const { app, id } = await setup();
    const res = await send(app, id, {
      imageBase64: Buffer.alloc(size * MIB, "a").toString("base64"),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.grade).toBe("pass");
  });

  it("refuses a larger body with a plain code and keeps the challenge open", async () => {
    const { app, id } = await setup();
    const res = await send(app, id, {
      imageBase64: Buffer.alloc(11 * MIB, "a").toString("base64"),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ ok: false, error: "photo_too_large" });
    expect((await send(app, id, { imageBase64 })).statusCode).toBe(200);
  });

  const large = { imageBase64: Buffer.alloc(10 * MIB, "a").toString("base64") };
  const small = { imageBase64: Buffer.alloc(100 * 1024, "a").toString("base64") };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** A model that holds the first photo until `release` is called. */
  function held() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const grading = new Promise<void>((resolve) => (started = resolve));
    let calls = 0;
    const vision: VisionModel = {
      async grade() {
        if (++calls === 1) {
          started();
          await gate;
        }
        return "unclear";
      },
    };
    return { vision, grading, release };
  }

  it("grades a small photo that arrives while a large one is graded", async () => {
    const model = held();
    const { app, id } = await setup(model.vision);
    const first = send(app, id, large).then((res) => res);
    await model.grading;
    const second = send(app, id, small).then((res) => res);
    await pause(50);
    model.release();
    expect((await second).statusCode).toBe(200);
    expect((await first).statusCode).toBe(200);
  });

  it("answers busy only after waiting, then takes the photo once there is room", async () => {
    const model = held();
    const { app, id } = await setup(model.vision, 100);
    const first = send(app, id, large).then((res) => res);
    await model.grading;
    const began = Date.now();
    const second = await send(app, id, small);
    expect(Date.now() - began).toBeGreaterThanOrEqual(90);
    expect(second.statusCode).toBe(503);
    expect(second.json()).toEqual({ ok: false, error: "busy" });
    model.release();
    expect((await first).statusCode).toBe(200);
    expect((await send(app, id, large)).statusCode).toBe(200);
  });

  it("keeps the room of a photo still being graded after its caller gave up", async () => {
    const model = held();
    const { app, id } = await setup(model.vision, 50);
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    const body = JSON.stringify(large);
    const caller = request(`${url}/wake/challenges/${id}/photo`, {
      method: "POST",
      headers: {
        "x-user-id": "u1",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    });
    caller.on("error", () => {});
    caller.end(body);
    await model.grading;
    caller.destroy();
    await pause(50);
    expect((await send(app, id, small)).statusCode).toBe(503);
    model.release();
    await pause(20);
    expect((await send(app, id, small)).statusCode).toBe(200);
    await app.close();
  });
});

describe("a photo over the provider's own limit", () => {
  const jpeg = (size: number) =>
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size)]);
  const provider = (name: "anthropic" | "openai") => {
    const urls: string[] = [];
    const vision = new ProviderVisionModel({
      resolveKey: async () => ({ provider: name, apiKey: "test-key", model: "m" }) as never,
      listModels: async () => (name === "anthropic" ? ["claude-sonnet-5"] : ["gpt-5"]),
      fetchFn: (async (url: string) => {
        urls.push(String(url));
        return new Response(
          JSON.stringify(
            name === "anthropic"
              ? { content: [{ type: "text", text: '{"grade":"pass"}' }] }
              : { choices: [{ message: { content: '{"grade":"pass"}' } }] },
          ),
        );
      }) as typeof fetch,
    });
    return { vision, urls };
  };

  it("is refused as too large without a call to Anthropic when it cannot be decoded", async () => {
    const { vision, urls } = provider("anthropic");
    const { app, id } = await setup(vision);
    const res = await send(app, id, { imageBase64: jpeg(8 * MIB).toString("base64") });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ ok: false, error: "photo_too_large" });
    expect(urls).toEqual([]);
    const next = await send(app, id, { imageBase64: jpeg(7 * MIB).toString("base64") });
    expect(next.statusCode).toBe(200);
    expect(urls).toHaveLength(1);
  });

  it("is sent to a provider without that limit", async () => {
    const { vision, urls } = provider("openai");
    const { app, id } = await setup(vision);
    await send(app, id, { imageBase64: jpeg(8 * MIB).toString("base64") });
    expect(urls).toHaveLength(1);
  });
});

/** The window of the default setting is 10 minutes. */
describe("a photo processed after the window closed", () => {
  it.each([
    ["inside the window", at(9 * MINUTE), 11 * MINUTE, 200],
    ["at the end of the window", at(10 * MINUTE), 3 * HOUR, 200],
    // Platform times are whole seconds and another clock: just before the request still counts.
    ["a second before the request", at(-1000), 11 * MINUTE, 200],
    ["after the window", at(10 * MINUTE + 1000), 11 * MINUTE, 410],
    ["long before the request", at(-HOUR), 11 * MINUTE, 410],
    ["more than a day before now", at(9 * MINUTE), 25 * HOUR, 410],
    ["in the future", at(HOUR), 11 * MINUTE, 410],
    ["not a time", "soon", 11 * MINUTE, 410],
    ["not given", undefined, 11 * MINUTE, 410],
  ])("sent %s", async (_name, sentAt, processedAfter, status) => {
    const { app, clock, id } = await setup();
    clock.now = new Date(NOW.getTime() + processedAfter);
    expect((await send(app, id, { imageBase64, sentAt })).statusCode).toBe(status);
  });

  it("does not let the send time refuse a photo processed inside the window", async () => {
    const { app, id } = await setup();
    expect((await send(app, id, { imageBase64, sentAt: at(-HOUR) })).statusCode).toBe(200);
  });
});
