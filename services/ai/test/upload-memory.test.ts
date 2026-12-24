import { EventEmitter } from "node:events";
import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import type { EvidenceReadModel } from "../src/evidence";
import { createUploadBudget, HELD_COUNT_LIMIT, UPLOAD_BODY_LIMIT } from "../src/upload-budget";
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

/**
 * Holds the first `held` calls until `release` is called; `running` once all of them run, `reached(n)`
 * once the n-th of them does.
 */
function gate(held = 1) {
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  const arrivals = Array.from({ length: held }, () => {
    let arrive!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    return { arrive, arrived };
  });
  let calls = 0;
  const hold = async () => {
    const arrival = arrivals[calls++];
    if (arrival) {
      arrival.arrive();
      await open;
    }
  };
  const reached = (n: number) => arrivals[n - 1]!.arrived;
  return { hold, reached, running: reached(held), release };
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

/**
 * Starts `count` large reads that stay in the model call, each once the one before is there. Large
 * bodies are decoded one at a time, so reads started together would wait for one another, and on a
 * slow machine one is refused when that takes longer than the short wait of a test.
 */
async function holdReads(app: App, reading: ReturnType<typeof gate>, count: number, first = 1) {
  const reads: ReturnType<typeof read>[] = [];
  for (let n = first; n < first + count; n++) {
    reads.push(read(app, large));
    await reading.reached(n);
  }
  return reads;
}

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
    const reads = await holdReads(all.app, all.reading, 4);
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
    const { app, id, reading, grading } = await setup(100, 3);
    // The largest photo that is never downscaled; a larger one is held alone (below).
    const first = photo(app, id, base64(7 * MIB));
    await grading.running;
    // The photo takes one of the 4 places: 3 reads fit beside it and a fourth does not.
    const others = await holdReads(app, reading, 3);
    expect((await read(app, large)).statusCode).toBe(503);
    reading.release();
    for (const res of await Promise.all(others)) expect(res.statusCode).toBe(200);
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

  // Fills the places with small reads: 14 MB bodies cost enough CPU to time out a busy CI runner.
  it("keeps the room of a read still running after its caller gave up", async () => {
    const { app, reading } = await setup(50, HELD_COUNT_LIMIT);
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    let closed!: () => void;
    const gone = new Promise<void>((resolve) => (closed = resolve));
    app.server.once("request", (_req, res) => res.once("close", closed));
    const payload = JSON.stringify(body(small));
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
    await reading.reached(1);
    const others = Array.from({ length: HELD_COUNT_LIMIT - 1 }, () => read(app, small));
    await reading.reached(HELD_COUNT_LIMIT);
    caller.destroy();
    // The service has seen the caller go; its read still runs.
    await gone;
    expect((await read(app, small)).statusCode).toBe(503);
    reading.release();
    for (const res of await Promise.all(others)) expect(res.statusCode).toBe(200);
    expect((await read(app, small)).statusCode).toBe(200);
    await app.close();
  });

  it("holds a bounded number of uploads at once, however small", async () => {
    const { app, reading } = await setup(100, HELD_COUNT_LIMIT);
    const reads = Array.from({ length: HELD_COUNT_LIMIT }, () => read(app, base64(1024)));
    await reading.reached(HELD_COUNT_LIMIT);
    const refused = await read(app, base64(1024));
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual(BUSY);
    reading.release();
    for (const res of await Promise.all(reads)) expect(res.statusCode).toBe(200);
    expect((await read(app, base64(1024))).statusCode).toBe(200);
  });
});

describe("a wake photo that may have to be downscaled", () => {
  /** Over the largest image a provider takes as it is (10 MiB of base64), so it may be decoded. */
  const oversize = base64(8 * MIB);

  it("waits while another upload is held, and is graded after it", async () => {
    const { app, id, reading, grading } = await setup(100);
    grading.release();
    const held = read(app, small);
    await reading.running;
    const refused = await photo(app, id, oversize);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual(BUSY);
    reading.release();
    await held;
    expect((await photo(app, id, oversize)).statusCode).toBe(200);
  });

  it("is let in as soon as the upload before it ends", async () => {
    const { app, id, reading, grading } = await setup();
    grading.release();
    const held = read(app, large);
    await reading.running;
    const waiting = photo(app, id, oversize);
    await pause(100);
    reading.release();
    expect((await held).statusCode).toBe(200);
    expect((await waiting).statusCode).toBe(200);
  });

  it("holds other uploads back while it is graded", async () => {
    const { app, id, reading, grading } = await setup(100);
    reading.release();
    const graded = photo(app, id, oversize);
    await grading.running;
    const refused = await read(app, small);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual(BUSY);
    grading.release();
    expect((await graded).statusCode).toBe(200);
    expect((await read(app, small)).statusCode).toBe(200);
  });

  it("is not overtaken by uploads that arrive while it waits", async () => {
    const { app, id, reading, grading } = await setup();
    const held = read(app, small);
    await reading.running;
    const waiting = photo(app, id, oversize);
    await pause(50);
    let later = false;
    const after = read(app, small).then((res) => {
      later = true;
      return res;
    });
    await pause(50);
    expect(later).toBe(false);
    reading.release();
    await grading.running;
    await pause(50);
    expect(later).toBe(false);
    grading.release();
    for (const res of await Promise.all([held, waiting, after])) expect(res.statusCode).toBe(200);
  });
});

describe("the upload budget around a photo held alone", () => {
  const collect = undefined;
  /** One request up to its handler, as far as the budget sees it. */
  function upload(
    budget: ReturnType<typeof createUploadBudget>,
    bytes: number,
    waitMs = 50,
    aloneAbove = MIB,
  ) {
    const route = budget.route({ maxWaitMs: waitMs, tooLarge: "x", aloneAbove });
    const raw = Object.assign(new EventEmitter(), { destroyed: false });
    const req = { headers: { "content-length": String(bytes) } } as never;
    let refused = false;
    const reply = {
      raw,
      code: () => reply,
      header: () => reply,
      send: () => (refused = true),
    };
    const admitted = route.onRequest(req, reply as never).then(() => !refused);
    return { req, raw, admitted };
  }

  it("keeps the bytes of a started upload after its caller has gone", async () => {
    const budget = createUploadBudget(collect);
    const quarter = UPLOAD_BODY_LIMIT;
    const uploads = Array.from({ length: 4 }, () => upload(budget, quarter, 50, Infinity));
    for (const [n, u] of uploads.entries()) {
      // Large bodies are decoded one at a time.
      expect(await u.admitted, `upload ${n}`).toBe(true);
      budget.start(u.req).decoded();
    }
    uploads[0]!.raw.emit("close");
    expect(await upload(budget, 100 * 1024, 50, Infinity).admitted).toBe(false);
  });

  it("lets the uploads behind it in when it stops waiting", async () => {
    const budget = createUploadBudget(collect);
    expect(await upload(budget, 100).admitted).toBe(true);
    const alone = upload(budget, 2 * MIB, 20);
    const behind = upload(budget, 100, 500);
    expect(await alone.admitted).toBe(false);
    expect(await behind.admitted).toBe(true);
  });

  it("stays alone when another alone upload, taken back after a close, ends", async () => {
    const budget = createUploadBudget(collect);
    const first = upload(budget, 2 * MIB);
    await first.admitted;
    // Closed before its handler ran: the room is given back, and taken again by the handler.
    first.raw.emit("close");
    await upload(budget, 2 * MIB).admitted;
    budget.start(first.req).release();
    expect(await upload(budget, 100).admitted).toBe(false);
  });
});
