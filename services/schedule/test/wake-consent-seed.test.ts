import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";
/** Defaults: wake 06:00 local (UTC+7), so 23:00Z the day before. */
const WAKE_TIME = new Date("2026-11-23T23:01:00.000Z");
const COMMIT = { "routine.wake.level": "commit" };
const BUTTON = { "routine.commit.wake": { method: "button" } };

async function setup(
  settings: Record<string, unknown>,
  consent: () => Promise<boolean> = async () => false,
) {
  const requests: string[] = [];
  let clock = new Date("2026-11-23T10:00:00.000Z");
  const app = await createApp(config, {
    now: () => clock,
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
  const list = () => app.inject({ method: "GET", url: "/routines", headers: H });
  const card = async (id = "wake") =>
    (await list()).json().data.routines.find((r: { id: string }) => r.id === id);
  const setClock = (at: Date) => void (clock = at);
  return { app, requests, list, card, setClock };
}

describe("seeding a wake-up set to commit in the settings", () => {
  it("does not commit the photo method without the wake_photo consent", async () => {
    const { card } = await setup(COMMIT);
    expect((await card()).level).toBe("remind");
    expect((await card("sleep")).level).toBe("track");
  });

  it("seeds the same way when another route reads the routines first", async () => {
    const { app, card } = await setup(COMMIT);
    const res = await app.inject({
      method: "PUT",
      url: "/routines/sleep",
      headers: H,
      payload: { time: "22:30" },
    });
    expect(res.statusCode).toBe(200);
    expect((await card()).level).toBe("remind");
  });

  it("commits once the consent is granted", async () => {
    const { card } = await setup(COMMIT, async () => true);
    expect((await card()).level).toBe("commit");
  });

  it("commits the button method without any consent", async () => {
    const { card } = await setup({ ...COMMIT, ...BUTTON });
    expect(await card()).toMatchObject({ level: "commit", commit: { method: "button" } });
  });

  it("stores nothing while the consent cannot be read", async () => {
    let up = false;
    const { list, card } = await setup(COMMIT, async () => {
      if (!up) throw new Error("identity down");
      return true;
    });
    const res = await list();
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("schedule.consent_unavailable");
    up = true;
    expect((await card()).level).toBe("commit");
  });
});

describe("a method switch at commit", () => {
  it("to web_activity is refused and keeps the photo challenge", async () => {
    const { app, card, requests } = await setup(COMMIT, async () => true);
    await card();
    const res = await app.inject({
      method: "PUT",
      url: "/routines/wake",
      headers: H,
      payload: { commit: { method: "web_activity" } },
    });
    expect(res.statusCode).toBe(400);
    await app.runWakeJob(WAKE_TIME);
    expect(requests).toEqual(["u1"]);
  });

  // A button proves less than a photo, so the switch waits for the next week (#1733).
  it("to button keeps the photo this week, then the button check-in replaces it", async () => {
    const { app, card, requests, setClock } = await setup(COMMIT, async () => true);
    await card();
    const res = await app.inject({
      method: "PUT",
      url: "/routines/wake",
      headers: H,
      payload: { commit: { method: "button" } },
    });
    expect(res.statusCode).toBe(200);
    await app.runWakeJob(WAKE_TIME);
    expect(requests).toEqual(["u1"]);
    // Monday of the next week, at wake time.
    const nextWeek = new Date("2026-11-29T23:01:00.000Z");
    setClock(nextWeek);
    await app.runWakeJob(nextWeek);
    expect(requests).toEqual(["u1"]);
  });
});
