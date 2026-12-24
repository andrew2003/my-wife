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

/** Holds the first `held` calls until `release` is called; `running` once all of them run. */
function gate(held = 1) {
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  let calls = 0;
  const hold = async () => {
    if (++calls <= held) {
      if (calls === held) started();
      await open;
    }
  };
  return { hold, running, release };
}

async function setup(waitMs = 2000, heldReads = 1) {
  const reading = gate(heldReads);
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

  it("reads the 4 files of one answer of 10 MiB each side by side", async () => {
    const files = 4;
    let release!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    let running = 0;
    const app = await createApp(config, {
      readSettings: async () => ({}),
      evidenceModel: {
        // Answers only once all of them are being read, so none may wait for another to end.
        async read() {
          if (++running === files) release();
          await open;
          return null;
        },
      },
      hasEvidenceConsent: async () => true,
      latestFaults: async () => [],
      evidenceWaitMs: 2000,
      publish: async () => {},
    });
    const answers = await Promise.all(Array.from({ length: files }, () => read(app, large)));
    expect(answers.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
  });

  /** Fills the budget with 4 reads of the largest file that stay in the model call. */
  async function full(waitMs: number) {
    const all = await setup(waitMs, 4);
    const reads = Array.from({ length: 4 }, () => read(all.app, large));
    await all.reading.running;
    return { ...all, reads };
  }

  it("answers a fifth large read 503 busy after waiting, then takes it", async () => {
    const { app, reading, reads } = await full(100);
    const began = Date.now();
    const fifth = await read(app, large);
    expect(Date.now() - began).toBeGreaterThanOrEqual(90);
    expect(fifth.statusCode).toBe(503);
    expect(fifth.json()).toEqual(BUSY);
    expect(fifth.headers["retry-after"]).toBeDefined();
    reading.release();
    for (const res of await Promise.all(reads)) expect(res.statusCode).toBe(200);
    expect((await read(app, large)).statusCode).toBe(200);
  });

  it("refuses a large wake photo while large reads hold the room, keeping the challenge open", async () => {
    const { app, id, reading, grading, reads } = await full(100);
    grading.release();
    const refused = await photo(app, id, large);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual(BUSY);
    reading.release();
    await Promise.all(reads);
    expect((await photo(app, id, small)).statusCode).toBe(200);
  });

  it("takes a small wake photo while a large file is read", async () => {
    const { app, id, reading, grading } = await setup(100);
    grading.release();
    const first = read(app, large);
    await reading.running;
    expect((await photo(app, id, small)).statusCode).toBe(200);
    reading.release();
    await first;
  });

  it("counts a wake photo being graded against the room of reads", async () => {
    const { app, id, reading, grading } = await setup(100);
    reading.release();
    const first = photo(app, id, large);
    await grading.running;
    const others = Array.from({ length: 4 }, () => read(app, large));
    const codes = (await Promise.all(others)).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 503).length).toBeLessThanOrEqual(1);
    grading.release();
    expect((await first).statusCode).toBe(200);
    expect((await read(app, large)).statusCode).toBe(200);
  });

  it("lets a waiting read in as soon as there is room", async () => {
    const { app, reading, reads } = await full(2000);
    const fifth = read(app, large);
    await pause(50);
    reading.release();
    for (const res of await Promise.all([...reads, fifth])) expect(res.statusCode).toBe(200);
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
    const { app, reading } = await setup(50, 4);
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
    const others = Array.from({ length: 3 }, () => read(app, large));
    await reading.running;
    caller.destroy();
    await pause(50);
    expect((await read(app, large)).statusCode).toBe(503);
    reading.release();
    await Promise.all(others);
    await pause(50);
    expect((await read(app, large)).statusCode).toBe(200);
    await app.close();
  });
});
