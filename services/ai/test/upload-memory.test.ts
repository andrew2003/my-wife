import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import type { EvidenceReadModel } from "../src/evidence";
import { FakeVisionModel, type VisionModel } from "../src/wake";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});
const MIB = 1024 * 1024;
const base64 = (bytes: number) => Buffer.alloc(bytes, "a").toString("base64");
const large = base64(10 * MIB);
const small = base64(100 * 1024);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds the first call until `release` is called. */
function gate() {
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  let calls = 0;
  const hold = async () => {
    if (++calls === 1) {
      started();
      await open;
    }
  };
  return { hold, running, release };
}

async function setup(waitMs = 2000) {
  const reading = gate();
  const grading = gate();
  const evidenceModel: EvidenceReadModel = {
    async read() {
      await reading.hold();
      return null;
    },
  };
  const visionModel: VisionModel = {
    async grade(input) {
      await grading.hold();
      return new FakeVisionModel().grade(input);
    },
  };
  const app = await createApp(config, {
    readSettings: async () => ({}),
    evidenceModel,
    visionModel,
    hasEvidenceConsent: async () => true,
    hasWakePhotoConsent: async () => true,
    latestFaults: async () => [],
    wakePhotoWaitMs: waitMs,
    evidenceWaitMs: waitMs,
    publish: async () => {},
  });
  const challenge = await app.inject({
    method: "POST",
    url: "/wake/challenges",
    headers: { "x-user-id": "u1" },
    payload: {},
  });
  const id = challenge.json().data.challengeId as string;
  return { app, id, reading, grading };
}
type App = Awaited<ReturnType<typeof setup>>["app"];
const body = (fileBase64: string) => ({
  faultType: "late_start",
  mimeType: "image/png",
  fileBase64,
});
const read = (app: App, fileBase64: string) =>
  app
    .inject({
      method: "POST",
      url: "/evidence/read",
      headers: { "x-user-id": "u1" },
      payload: body(fileBase64),
    })
    .then((res) => res);
const photo = (app: App, id: string, imageBase64: string) =>
  app
    .inject({
      method: "POST",
      url: `/wake/challenges/${id}/photo`,
      headers: { "x-user-id": "u1" },
      payload: { imageBase64 },
    })
    .then((res) => res);
const BUSY = { ok: false, error: "busy" };

describe("memory budget shared by evidence reads and wake photos", () => {
  it("reads an evidence file of 10 MiB", async () => {
    const { app, reading } = await setup();
    reading.release();
    expect((await read(app, large)).statusCode).toBe(200);
  });

  it.each([11, 36])("refuses an evidence file of %i MiB before reading it", async (size) => {
    const { app, reading } = await setup();
    reading.release();
    const res = await read(app, base64(size * MIB));
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ ok: false, error: "file_too_large" });
    expect((await read(app, large)).statusCode).toBe(200);
  });

  it("answers a second large read 503 busy after waiting, then takes it", async () => {
    const { app, reading } = await setup(100);
    const first = read(app, large);
    await reading.running;
    const began = Date.now();
    const second = await read(app, large);
    expect(Date.now() - began).toBeGreaterThanOrEqual(90);
    expect(second.statusCode).toBe(503);
    expect(second.json()).toEqual(BUSY);
    expect(second.headers["retry-after"]).toBeDefined();
    reading.release();
    expect((await first).statusCode).toBe(200);
    expect((await read(app, large)).statusCode).toBe(200);
  });

  it("refuses a wake photo while a large read holds the room, keeping the challenge open", async () => {
    const { app, id, reading, grading } = await setup(100);
    grading.release();
    const first = read(app, large);
    await reading.running;
    const refused = await photo(app, id, small);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual(BUSY);
    reading.release();
    await first;
    expect((await photo(app, id, small)).statusCode).toBe(200);
  });

  it("refuses a read while a large wake photo is graded", async () => {
    const { app, id, reading, grading } = await setup(100);
    reading.release();
    const first = photo(app, id, large);
    await grading.running;
    const refused = await read(app, small);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual(BUSY);
    grading.release();
    expect((await first).statusCode).toBe(200);
    expect((await read(app, small)).statusCode).toBe(200);
  });

  it("lets a waiting read in as soon as there is room", async () => {
    const { app, reading } = await setup();
    const first = read(app, large);
    await reading.running;
    const second = read(app, large);
    await pause(50);
    reading.release();
    expect((await first).statusCode).toBe(200);
    expect((await second).statusCode).toBe(200);
  });

  it("reads small files side by side", async () => {
    const { app, reading } = await setup(100);
    const first = read(app, small);
    await reading.running;
    expect((await read(app, small)).statusCode).toBe(200);
    reading.release();
    await first;
  });

  it("gives the room back after a refused request", async () => {
    const { app, reading } = await setup(50);
    reading.release();
    const bad = await app.inject({
      method: "POST",
      url: "/evidence/read",
      headers: { "x-user-id": "u1" },
      payload: { fileBase64: large },
    });
    expect(bad.statusCode).toBe(400);
    expect((await read(app, large)).statusCode).toBe(200);
  });

  it("keeps the room of a read still running after its caller gave up", async () => {
    const { app, reading } = await setup(50);
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    const payload = JSON.stringify(body(large));
    const caller = request(`${url}/evidence/read`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-user-id": "u1",
      },
    });
    caller.on("error", () => {});
    caller.end(payload);
    await reading.running;
    caller.destroy();
    await pause(50);
    expect((await read(app, large)).statusCode).toBe(503);
    reading.release();
    await pause(50);
    expect((await read(app, large)).statusCode).toBe(200);
    await app.close();
  });
});
