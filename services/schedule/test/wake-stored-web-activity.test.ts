import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createMemoryRoutineDefStore, seedRoutineDefs } from "../src/routine-defs";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
const NOW = new Date("2026-11-23T10:00:00.000Z");
/** Defaults: wake 06:00 local (UTC+7), so 23:00Z the day before. */
const WAKE_TIME = new Date("2026-11-23T23:01:00.000Z");

/** A wake-up saved with `web_activity`, before the server refused it. */
async function setup(level: "remind" | "commit", consent: () => Promise<boolean>) {
  const store = createMemoryRoutineDefStore();
  for (const d of seedRoutineDefs("u1", {}, new Date("2026-11-01T00:00:00.000Z"))) {
    store.put(
      d.id === "wake" ? { ...d, level, commit: { ...d.commit, method: "web_activity" } } : d,
    );
  }
  const requests: string[] = [];
  const app = await createApp(config, {
    now: () => NOW,
    readSettings: async () => ({}),
    routineDefStore: store,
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
  const card = async () => {
    const res = await app.inject({ method: "GET", url: "/routines", headers: H });
    return res.json().data.routines.find((r: { id: string }) => r.id === "wake");
  };
  const raise = () =>
    app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: "wake", from: level, to: "commit" },
    });
  const edit = (commit: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: "/routines/wake", headers: H, payload: { commit } });
  return { app, requests, card, raise, edit };
}

const denied = async () => false;
const granted = async () => true;
const unavailable = async () => {
  throw new Error("identity down");
};

describe("a wake-up stored with web_activity", () => {
  it("is read as the photo challenge", async () => {
    const { card } = await setup("remind", denied);
    const wake = await card();
    expect(wake.commit.method).toBe("photo_challenge");
    expect(wake.inForce.method).toBe("photo_challenge");
    expect(wake.heldChanges).toEqual([]);
  });

  it.each([
    [denied, 409, "schedule.wake_photo_consent_required"],
    [unavailable, 503, "schedule.consent_unavailable"],
  ])("is not raised to commit without the consent", async (consent, status, code) => {
    const { raise, card } = await setup("remind", consent);
    const res = await raise();
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
    expect((await card()).level).toBe("remind");
  });

  it("is raised to commit with the consent and asks for the photo", async () => {
    const { app, raise, card, requests } = await setup("remind", granted);
    expect((await raise()).statusCode).toBe(200);
    expect(await card()).toMatchObject({
      level: "commit",
      commit: { method: "photo_challenge" },
    });
    await app.runWakeJob(WAKE_TIME);
    expect(requests).toEqual(["u1"]);
  });

  it("keeps the photo until next week when a committed one switches to the button", async () => {
    const { app, edit, card, requests } = await setup("commit", granted);
    expect((await edit({ method: "button" })).statusCode).toBe(200);
    expect((await card()).inForce.method).toBe("photo_challenge");
    await app.runWakeJob(WAKE_TIME);
    expect(requests).toEqual(["u1"]);
  });

  it("is refused web_activity again", async () => {
    const { edit } = await setup("commit", granted);
    const res = await edit({ method: "web_activity" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("schedule.method_not_allowed");
  });
});
