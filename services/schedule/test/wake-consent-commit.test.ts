import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, createWakeConsentReader } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
/** Defaults: wake 06:00 local (UTC+7), so 23:00Z the day before. */
const WAKE_TIME = new Date("2026-11-23T23:01:00.000Z");

async function setup(consent: () => Promise<boolean>, settings: Record<string, unknown> = {}) {
  const requests: string[] = [];
  const app = await createApp(config, {
    now: () => new Date("2026-11-23T10:00:00.000Z"),
    readSettings: async () => settings,
    hasWakePhotoConsent: consent,
    generateWakeChallenge: async () => ({ challengeId: CID, key: "k", params: {} }),
    sendPhotoRequest: async (userId) => void requests.push(userId),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const change = (to: string, routineId = "wake") =>
    app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId, from: "remind", to },
    });
  const edit = (commit: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: "/routines/wake", headers: H, payload: { commit } });
  const card = async () => {
    const res = await app.inject({ method: "GET", url: "/routines", headers: H });
    return res.json().data.routines.find((r: { id: string }) => r.id === "wake");
  };
  return { app, requests, change, edit, card };
}

const denied = async () => false;
const granted = async () => true;
const unavailable = async () => {
  throw new Error("identity down");
};

describe("raising wake-up to commit needs the wake_photo consent", () => {
  it("refuses the raise with the photo method and keeps the level", async () => {
    const { change, card } = await setup(denied);
    const res = await change("commit");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      ok: false,
      error: { code: "schedule.wake_photo_consent_required" },
    });
    expect((await card()).level).toBe("remind");
  });

  it("allows the raise once the consent is granted", async () => {
    const { change, card } = await setup(granted);
    expect((await change("commit")).statusCode).toBe(200);
    expect((await card()).level).toBe("commit");
  });

  it("refuses while the consent cannot be read", async () => {
    const { change, card } = await setup(unavailable);
    const res = await change("commit");
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("schedule.consent_unavailable");
    expect((await card()).level).toBe("remind");
  });

  it("asks nothing for other levels or other routines", async () => {
    const { change } = await setup(denied);
    expect((await change("track")).statusCode).toBe(200);
    expect((await change("commit", "sleep")).statusCode).toBe(200);
  });

  it("asks nothing with the button method, but refuses switching to photo at commit", async () => {
    const { change, edit, card } = await setup(denied);
    expect((await edit({ method: "button" })).statusCode).toBe(200);
    expect((await change("commit")).statusCode).toBe(200);
    const res = await edit({ method: "photo_challenge", graceMinutes: 3 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.wake_photo_consent_required");
    expect((await card()).commit).toMatchObject({ method: "button", graceMinutes: 15 });
  });

  it("lets other fields of a committed photo wake-up be edited", async () => {
    let ok = true;
    const { change, edit } = await setup(async () => ok);
    await change("commit");
    ok = false;
    expect((await edit({ method: "photo_challenge", faultWeight: 1 })).statusCode).toBe(200);
  });
});

describe("the photo job follows the level of the routines screen", () => {
  it("sends the challenge after wake-up was raised from off to commit", async () => {
    const { app, change, requests } = await setup(granted, { "routine.wake.level": "off" });
    await change("commit");
    await app.runWakeJob(WAKE_TIME);
    expect(requests).toEqual(["u1"]);
  });

  it("keeps sending while a lowering from commit to off is pending", async () => {
    const { app, change, requests } = await setup(granted);
    await change("commit");
    await change("off");
    await app.runWakeJob(WAKE_TIME);
    expect(requests).toEqual(["u1"]);
  });
});

describe("wake consent reader", () => {
  const answer = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("reads the grant from identity", async () => {
    const calls: [string, unknown][] = [];
    const read = createWakeConsentReader(() => "http://identity", (async (
      url: string,
      init: RequestInit,
    ) => {
      calls.push([url, init.headers]);
      return new Response(JSON.stringify({ ok: true, data: { granted: true } }));
    }) as unknown as typeof fetch);
    await expect(read("u1")).resolves.toBe(true);
    expect(calls).toEqual([["http://identity/consents/wake_photo/check", { "x-user-id": "u1" }]]);
  });

  it("throws without a clear answer", async () => {
    await expect(createWakeConsentReader("http://i", answer(500, {}))("u1")).rejects.toThrow();
    await expect(
      createWakeConsentReader("http://i", answer(200, { ok: true, data: {} }))("u1"),
    ).rejects.toThrow();
  });
});
