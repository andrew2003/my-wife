import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { FakeVisionModel, InMemoryChallengeStore, InMemoryFailedPhotoStore } from "../src/wake";
import { pickVisionModel } from "../src/wake/vision-picker";

const NOW = new Date("2026-11-26T23:00:00.000Z");
const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
  SECRETS_MASTER_KEY: randomBytes(32).toString("base64"),
});

async function setup(hasVisionModel?: (userId: string) => Promise<boolean>) {
  const failedPhotos = new InMemoryFailedPhotoStore();
  const app = await createApp(config, {
    readSettings: async () => ({}),
    visionModel: new FakeVisionModel(),
    hasWakePhotoConsent: async () => true,
    failedPhotoStore: failedPhotos,
    ...(hasVisionModel ? { hasVisionModel } : {}),
    now: () => NOW,
    publish: async () => {},
  });
  return { app, failedPhotos };
}
type App = Awaited<ReturnType<typeof setup>>["app"];
const H = { "x-user-id": "u1" };
const challenge = async (app: App) =>
  (await app.inject({ method: "POST", url: "/wake/challenges", headers: H, payload: {} })).json();
const photo = (app: App, id: string, body: string) =>
  app.inject({
    method: "POST",
    url: `/wake/challenges/${id}/photo`,
    headers: H,
    payload: { imageBase64: Buffer.from(body).toString("base64") },
  });

describe("pickVisionModel (chosen by code from the provider list)", () => {
  const cases: [Parameters<typeof pickVisionModel>[0], string[], string | null][] = [
    ["anthropic", ["claude-haiku-4", "claude-sonnet-4"], "claude-sonnet-4"],
    ["openai", ["gpt-3.5-turbo", "text-embedding-3", "gpt-4o"], "gpt-4o"],
    ["openai", ["gpt-3.5-turbo", "text-embedding-3"], null],
    ["google", ["gemini-1.5-pro", "embedding-001"], "gemini-1.5-pro"],
    ["anthropic", [], null],
  ];
  it.each(cases)("%s %j -> %s", (provider, models, expected) => {
    expect(pickVisionModel(provider, models)).toBe(expected);
  });
});

describe("no vision-capable model", () => {
  it("falls back to a button plus a quick question and asks for no photo", async () => {
    const { app } = await setup(async () => false);
    const res = await app.inject({
      method: "POST",
      url: "/wake/challenges",
      headers: H,
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    const data = res.json().data;
    expect(data.method).toBe("button");
    expect(data.challengeId).toBeUndefined();
    expect(data.text).not.toMatch(/^ai\./);
    expect(data.quickQuestion).toBeTruthy();
    expect(data.quickQuestion).not.toMatch(/^ai\./);
  });

  it("keeps the photo challenge when a vision model exists", async () => {
    const { app } = await setup(async () => true);
    expect((await challenge(app)).data.method).toBe("photo");
  });
});

describe("photo retention until the fault is final", () => {
  it("deletes a passing photo right after grading and keeps nothing", async () => {
    const { app, failedPhotos } = await setup();
    await photo(app, (await challenge(app)).data.challengeId, "fine");
    expect(failedPhotos.size()).toBe(0);
  });

  it("keeps a failing photo until its fault is final, then deletes it", async () => {
    const { app, failedPhotos } = await setup();
    const id = (await challenge(app)).data.challengeId as string;
    await photo(app, id, "fail:x");
    expect(failedPhotos.size()).toBe(1);
    const link = await app.inject({
      method: "PUT",
      url: `/wake/challenges/${id}/fault`,
      headers: H,
      payload: { faultId: "f1" },
    });
    expect(link.statusCode).toBe(200);
    const other = await app.inject({
      method: "POST",
      url: "/wake/faults/f2/final",
      headers: H,
      payload: {},
    });
    expect(other.json().data.deleted).toBe(0);
    expect(failedPhotos.size()).toBe(1);
    const fin = await app.inject({
      method: "POST",
      url: "/wake/faults/f1/final",
      headers: H,
      payload: {},
    });
    expect(fin.json().data.deleted).toBe(1);
    expect(failedPhotos.size()).toBe(0);
  });

  it("scopes linking and deleting to the calling user", async () => {
    const { app, failedPhotos } = await setup();
    const id = (await challenge(app)).data.challengeId as string;
    await photo(app, id, "fail:x");
    const U2 = { "x-user-id": "u2" };
    const link = await app.inject({
      method: "PUT",
      url: `/wake/challenges/${id}/fault`,
      headers: U2,
      payload: { faultId: "f1" },
    });
    expect(link.json().data.linked).toBe(0);
    await app.inject({
      method: "PUT",
      url: `/wake/challenges/${id}/fault`,
      headers: H,
      payload: { faultId: "f1" },
    });
    const fin = await app.inject({
      method: "POST",
      url: "/wake/faults/f1/final",
      headers: U2,
      payload: {},
    });
    expect(fin.json().data.deleted).toBe(0);
    expect(failedPhotos.size()).toBe(1);
  });

  it("creates no photo challenge in button mode", async () => {
    const challenges = new InMemoryChallengeStore();
    const app = await createApp(config, {
      readSettings: async () => ({}),
      visionModel: new FakeVisionModel(),
      hasWakePhotoConsent: async () => true,
      challengeStore: challenges,
      hasVisionModel: async () => false,
      now: () => NOW,
      publish: async () => {},
    });
    const res = await app.inject({
      method: "POST",
      url: "/wake/challenges",
      headers: H,
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    expect(challenges.size()).toBe(0);
  });
});
