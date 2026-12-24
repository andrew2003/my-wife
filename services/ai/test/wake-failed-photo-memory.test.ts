import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { decryptBytes, keyringFrom } from "../src/keys/secrets-crypto";
import { InMemoryFailedPhotoStore } from "../src/wake";

const master = Buffer.alloc(32, 7).toString("base64");
const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: master,
});
const NOW = new Date("2026-11-26T23:00:00.000Z");
const HOUR = 3_600_000;
/** Nonce and tag of the sealed bytes. */
const OVERHEAD = 28;

async function setup(cap?: number) {
  const clock = { now: NOW };
  const events: string[] = [];
  const store = new InMemoryFailedPhotoStore(cap);
  const app = await createApp(config, {
    readSettings: async () => ({}),
    hasWakePhotoConsent: async () => true,
    failedPhotoStore: store,
    now: () => clock.now,
    publish: async (e) => {
      events.push(e.name);
    },
  });
  const wake = app.wakePhotos;
  /** A new challenge and a failing photo of exactly `size` bytes for it. */
  const fail = async (size: number, userId = "u1") => {
    const challenge = await wake.createChallenge(userId, clock.now);
    const image = Buffer.alloc(size, "z");
    image.write("fail");
    const outcome = await wake.submitPhoto(userId, challenge.id, image, clock.now);
    expect(outcome).toEqual({ grade: "fail", next: "done" });
    return challenge.id;
  };
  return { app, wake, store, events, clock, fail };
}
const challenges = (store: InMemoryFailedPhotoStore) => store.dump().map((p) => p.challengeId);
const later = (clock: { now: Date }, ms: number) => (clock.now = new Date(NOW.getTime() + ms));

describe("kept failing photos in memory", () => {
  it("stores the sealed bytes without base64 and can open them again", async () => {
    const { store, fail } = await setup();
    await fail(3000);
    const [kept] = store.dump();
    expect(kept!.sealed.payload).toBeInstanceOf(Buffer);
    expect(kept!.sealed.payload.length).toBe(3000 + OVERHEAD);
    expect(kept!.sealed.payload.includes(Buffer.from("z".repeat(16)))).toBe(false);
    const ring = keyringFrom(config)!;
    const opened = decryptBytes(kept!.sealed, ring, `u1:wake_photo:${kept!.id}`);
    expect(opened.length).toBe(3000);
    expect(opened.subarray(0, 4).toString()).toBe("fail");
  });

  it("caps the total by dropping the oldest, without failing or announcing anything", async () => {
    const { store, events, clock, fail } = await setup(2 * (1000 + OVERHEAD));
    await fail(1000);
    later(clock, 1000);
    const second = await fail(1000, "u2");
    later(clock, 2000);
    const third = await fail(1000);
    expect(challenges(store)).toEqual([second, third]);
    expect(events).toEqual(["ai.photo_graded", "ai.photo_graded", "ai.photo_graded"]);
  });

  it("drops a photo without a fault before an older one with a fault", async () => {
    const { wake, store, clock, fail } = await setup(2 * (1000 + OVERHEAD));
    const first = await fail(1000);
    await wake.linkFault("u1", first, "f1");
    later(clock, 1000);
    await fail(1000, "u2");
    later(clock, 2000);
    const third = await fail(1000, "u3");
    expect(challenges(store)).toEqual([first, third]);
  });

  it("holds 20 MiB by default", async () => {
    const { store, fail } = await setup();
    for (let i = 0; i < 3; i++) await fail(8 * 1024 * 1024);
    expect(store.size()).toBe(2);
  });
});

describe("a photo graded after its wake_late fault opened", () => {
  it("is linked to the fault and deleted when that fault is final", async () => {
    const { wake, store, clock, fail } = await setup();
    await wake.linkWakeFault("u1", "f1", NOW);
    later(clock, 60_000);
    await fail(100);
    expect(store.dump().map((p) => p.faultId)).toEqual(["f1"]);
    expect(await wake.faultFinal("u1", "f1")).toBe(1);
    expect(store.size()).toBe(0);
  });

  it("is not kept when that fault is already final", async () => {
    const { wake, store, clock, fail } = await setup();
    await wake.linkWakeFault("u1", "f1", NOW);
    await wake.faultFinal("u1", "f1");
    later(clock, 60_000);
    await fail(100);
    expect(store.size()).toBe(0);
  });

  it("is not linked to another user's fault or to another morning's", async () => {
    const { wake, store, clock, fail } = await setup();
    await wake.linkWakeFault("u2", "f2", NOW);
    await wake.linkWakeFault("u1", "f1", new Date(NOW.getTime() - 24 * HOUR));
    later(clock, 60_000);
    await fail(100);
    expect(store.dump().map((p) => p.faultId)).toEqual([undefined]);
  });
});
