import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createDeployedApp } from "../src/deployed";
import { FakeEvidenceReadModel } from "../src/evidence";
import { FakeVisionModel, InMemoryFailedPhotoStore } from "../src/wake";

const NOW = new Date("2026-11-26T23:00:00.000Z");
const HOUR = 3_600_000;
const SWEEP_MS = 1_000;
const H = { "x-user-id": "u1" };

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  NATS_SUBJECT_PREFIX: "t",
  SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
});

/** In-memory stand-in for core NATS subscriptions. */
function fakeNats() {
  const queues = new Map<string, (data: string) => void>();
  return {
    isClosed: () => false,
    subscribe(name: string) {
      const buffer: string[] = [];
      let wake: (() => void) | undefined;
      let closed = false;
      queues.set(name, (data) => {
        buffer.push(data);
        wake?.();
      });
      return {
        unsubscribe() {
          closed = true;
          wake?.();
        },
        async *[Symbol.asyncIterator]() {
          while (!closed) {
            const next = buffer.shift();
            if (next !== undefined) yield { string: () => next };
            else await new Promise<void>((resolve) => (wake = resolve));
          }
        },
      };
    },
    emit(type: string, payload: unknown, userId = "u1") {
      const event = {
        id: "evt-1",
        type,
        occurredAt: clock.now.toISOString(),
        userId,
        schemaVersion: 1,
        payload,
      };
      queues.get(`t.${type}`)?.(JSON.stringify(event));
    },
  };
}

const clock = { now: NOW };
const stops: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.useRealTimers();
});

async function setup() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  clock.now = NOW;
  /** What identity answers for the consent check; `"down"` means it cannot answer. */
  const identity = { granted: true as boolean | "down" };
  const asked: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    asked.push(String(url));
    if (identity.granted === "down") throw new Error("unreachable");
    return new Response(
      JSON.stringify({ ok: true, data: { kind: "wake_photo", granted: identity.granted } }),
    );
  }) as typeof fetch;
  const nats = fakeNats();
  const vision = new FakeVisionModel();
  const grade = vi.spyOn(vision, "grade");
  const photos = new InMemoryFailedPhotoStore();
  /** What `rules` knows about each fault; `"down"` means it cannot answer. */
  const rules = { faults: {} as Record<string, { type: string; occurredAt: string }> | "down" };
  const faultGet = vi.fn(async (_userId: string, faultId: string) => {
    if (rules.faults === "down") throw new Error("unreachable");
    const fault = rules.faults[faultId];
    return fault
      ? {
          id: faultId,
          status: "final",
          outcome: "waived_system",
          points: 0,
          systemCause: null,
          ...fault,
        }
      : null;
  });
  const evidenceModel = new FakeEvidenceReadModel();
  const read = vi.spyOn(evidenceModel, "read");
  const app = await createDeployedApp(config, {
    nats,
    faultSource: { get: faultGet },
    evidenceModel,
    identityUrl: "http://identity.test",
    fetchFn,
    sweepIntervalMs: SWEEP_MS,
    visionModel: vision,
    hasVisionModel: async () => true,
    failedPhotoStore: photos,
    readSettings: async () => ({}),
    now: () => clock.now,
  });
  stops.push(() => app.close());
  return { app, nats, identity, asked, grade, photos, rules, faultGet, read };
}
type App = Awaited<ReturnType<typeof createDeployedApp>>;

const newChallenge = (app: App) =>
  app.inject({ method: "POST", url: "/wake/challenges", headers: H, payload: {} });
const sendPhoto = (app: App, id: string, body = "fail:bed") =>
  app.inject({
    method: "POST",
    url: `/wake/challenges/${id}/photo`,
    headers: H,
    payload: { imageBase64: Buffer.from(body).toString("base64") },
  });
const keepPhoto = async (app: App) => {
  const id = (await newChallenge(app)).json().data.challengeId as string;
  expect((await sendPhoto(app, id)).statusCode).toBe(200);
  return id;
};
const sweep = () => vi.advanceTimersByTimeAsync(SWEEP_MS);

describe("wake photo consent in the deployed service", () => {
  it.each([
    ["not granted", false],
    ["unreadable", "down"],
  ] as const)("refuses a challenge when the consent is %s", async (_name, granted) => {
    const { app, identity, asked } = await setup();
    identity.granted = granted;
    const res = await newChallenge(app);
    expect(res.statusCode).toBe(403);
    expect(asked).toContain("http://identity.test/consents/wake_photo/check");
  });

  it.each([
    ["withdrawn", false, 403],
    ["unreadable", "down", 503],
  ] as const)(
    "sends no photo to the model when the consent is %s after the challenge",
    async (_name, granted, status) => {
      const { app, identity, grade, photos } = await setup();
      const id = (await newChallenge(app)).json().data.challengeId as string;
      identity.granted = granted;
      const res = await sendPhoto(app, id);
      expect(res.statusCode).toBe(status);
      expect(grade).not.toHaveBeenCalled();
      expect(photos.size()).toBe(0);
    },
  );

  it("does not keep a photo whose consent is withdrawn while it is graded", async () => {
    const { app, identity, grade, photos } = await setup();
    const id = (await newChallenge(app)).json().data.challengeId as string;
    grade.mockImplementationOnce(async () => {
      identity.granted = false;
      return "fail";
    });
    await sendPhoto(app, id);
    expect(photos.size()).toBe(0);
  });

  it("keeps the earlier photos when identity goes down while one is graded", async () => {
    const { app, identity, grade, photos } = await setup();
    await keepPhoto(app);
    const id = (await newChallenge(app)).json().data.challengeId as string;
    grade.mockImplementationOnce(async () => {
      identity.granted = "down";
      return "fail";
    });
    expect((await sendPhoto(app, id)).statusCode).toBe(200);
    expect(photos.size()).toBe(2);
  });
});

describe("wake photo deletion in the deployed service", () => {
  it("deletes the photos on consent.revoked for wake_photo only", async () => {
    const { app, nats, photos } = await setup();
    await keepPhoto(app);
    nats.emit("consent.revoked", { kind: "evidence" });
    nats.emit("consent.revoked", { kind: "wake_photo" }, "someone-else");
    await vi.waitFor(() => expect(photos.size()).toBe(1));
    nats.emit("consent.revoked", { kind: "wake_photo" });
    await vi.waitFor(() => expect(photos.size()).toBe(0));
  });

  it("deletes on the next sweep when the revocation event was lost", async () => {
    const { app, identity, photos } = await setup();
    await keepPhoto(app);
    identity.granted = "down";
    await sweep();
    expect(photos.size()).toBe(1);
    identity.granted = false;
    await sweep();
    expect(photos.size()).toBe(0);
  });

  it("deletes a photo past its retention time without any request", async () => {
    const { app, photos } = await setup();
    await keepPhoto(app);
    clock.now = new Date(NOW.getTime() + 23 * HOUR);
    await sweep();
    expect(photos.size()).toBe(1);
    clock.now = new Date(NOW.getTime() + 24 * HOUR);
    await sweep();
    expect(photos.size()).toBe(0);
  });

  it("deletes the photo when the wake_late fault of that morning is final", async () => {
    const { app, nats, photos } = await setup();
    await keepPhoto(app);
    const occurredAt = new Date(NOW.getTime() + HOUR).toISOString();
    nats.emit("fault.opened", {
      faultId: "fault-1",
      type: "wake_late",
      occurredAt,
      faultDeadline: occurredAt,
    });
    nats.emit("fault.final", { faultId: "other", outcome: "kept", points: 1, cause: null });
    nats.emit("fault.final", { faultId: "fault-1", outcome: "kept", points: 1, cause: null });
    await vi.waitFor(() => expect(photos.size()).toBe(0));
  });

  it.each([
    ["another fault type", "bedtime_missed", HOUR],
    ["another day", "wake_late", 24 * HOUR],
  ])("does not tie the photo to %s", async (_name, type, offset) => {
    const { app, nats, photos } = await setup();
    await keepPhoto(app);
    const occurredAt = new Date(NOW.getTime() + offset).toISOString();
    nats.emit("fault.opened", { faultId: "f", type, occurredAt, faultDeadline: occurredAt });
    nats.emit("fault.final", { faultId: "f", outcome: "kept", points: 1, cause: null });
    await sweep();
    expect(photos.size()).toBe(1);
  });

  const final = { outcome: "waived_system", points: 0, cause: "admin_incident" };
  const LATE = new Date(NOW.getTime() + HOUR).toISOString();

  it("deletes the photo of a wake_late fault that is final at detection", async () => {
    const { app, nats, photos, rules } = await setup();
    await keepPhoto(app);
    // No `fault.opened` is ever published for such a fault.
    rules.faults = { "fault-1": { type: "wake_late", occurredAt: LATE } };
    nats.emit("fault.final", { faultId: "fault-1", ...final });
    await vi.waitFor(() => expect(photos.size()).toBe(0));
  });

  it.each([
    ["another fault type", { f: { type: "bedtime_missed", occurredAt: LATE } }],
    [
      "another day",
      { f: { type: "wake_late", occurredAt: new Date(NOW.getTime() + 24 * HOUR).toISOString() } },
    ],
    ["an unknown fault", {}],
    ["unreadable rules", "down" as const],
  ])("keeps the photo on a final fault of %s", async (_name, faults) => {
    const { app, nats, photos, rules, faultGet } = await setup();
    await keepPhoto(app);
    rules.faults = faults;
    nats.emit("fault.final", { faultId: "f", ...final });
    await vi.waitFor(() => expect(faultGet).toHaveBeenCalledWith("u1", "f"));
    await sweep();
    expect(photos.size()).toBe(1);
  });

  it("asks rules nothing for a user without a kept photo", async () => {
    const { app, nats, photos, faultGet } = await setup();
    await keepPhoto(app);
    nats.emit("fault.final", { faultId: "f", ...final }, "someone-else");
    await sweep();
    expect(faultGet).not.toHaveBeenCalled();
    expect(photos.size()).toBe(1);
  });

  it.each([
    ["not granted", false],
    ["unreadable", "down"],
  ] as const)("reads no evidence file when the consent is %s", async (_name, granted) => {
    const { app, identity, asked, read } = await setup();
    identity.granted = granted;
    const res = await app.inject({
      method: "POST",
      url: "/evidence/read",
      headers: H,
      payload: {
        faultType: "late_start",
        mimeType: "image/png",
        fileBase64: Buffer.from("file").toString("base64"),
      },
    });
    expect(res.statusCode).toBe(403);
    expect(asked).toContain("http://identity.test/consents/evidence/check");
    expect(read).not.toHaveBeenCalled();
  });

  it("is what the container entry point starts", async () => {
    const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("createDeployedApp(config,");
  });
});
