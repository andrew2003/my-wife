import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { FakeVisionModel, type VisionModel } from "../src/wake";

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

async function setup(vision: VisionModel = new FakeVisionModel()) {
  const clock = { now: NOW };
  const app = await createApp(config, {
    readSettings: async () => ({}),
    visionModel: vision,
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

  it("refuses a second large photo while one is being graded, then takes it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const grading = new Promise<void>((resolve) => (started = resolve));
    const { app, id } = await setup({
      async grade() {
        started();
        await gate;
        return "unclear";
      },
    });
    const large = { imageBase64: Buffer.alloc(8 * MIB, "a").toString("base64") };
    const first = send(app, id, large).then((res) => res);
    await grading;
    const second = await send(app, id, large);
    expect(second.statusCode).toBe(503);
    expect(second.json()).toEqual({ ok: false, error: "busy" });
    release();
    expect((await first).statusCode).toBe(200);
    expect((await send(app, id, large)).statusCode).toBe(200);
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
