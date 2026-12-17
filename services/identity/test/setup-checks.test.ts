import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore, createSetupChecks, type IdentityDeps } from "../src/index";
import type { IdentityStore } from "../src/store";

const NOW = new Date("2026-01-01T00:00:00Z");

type Reply = { status?: number; body: unknown } | "down";
type Services = { telegram?: Reply; discord?: Reply; keys?: Reply };

const channel = (linked: boolean, extra: object): Reply => ({
  body: { ok: true, data: { connected: linked, linked, ...extra } },
});
const telegram = (linked: boolean) => channel(linked, { botUsername: "bot" });
const discord = (linked: boolean) => channel(linked, { applicationId: "app" });
const keys = (...rows: { valid: boolean; role?: string }[]): Reply => ({
  body: {
    ok: true,
    data: {
      keys: rows.map((r, i) => ({
        provider: "openai",
        model: "m",
        keyId: `key_${i}`,
        valid: r.valid,
        role: r.role ?? "primary",
      })),
      nextCursor: null,
    },
  },
});

/** notify and ai as seen over internal REST; `services` can be changed between requests. */
function fakeServices(services: Services) {
  const calls: { url: string; userId: string | undefined }[] = [];
  const fetchFn = (async (input: string, init?: RequestInit) => {
    calls.push({ url: input, userId: (init?.headers as Record<string, string>)["x-user-id"] });
    const reply = input.startsWith("http://ai/keys")
      ? services.keys
      : input === "http://notify/channels/telegram"
        ? services.telegram
        : services.discord;
    if (!reply || reply === "down") throw new Error("connection refused");
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  const checks = createSetupChecks({
    notifyUrl: () => "http://notify",
    aiUrl: () => "http://ai",
    budgetUrl: () => "http://budget",
    ingestUrl: () => "http://ingest",
    fetch: fetchFn,
  });
  return { checks, calls };
}

const config = loadConfig({
  SESSION_SECRET: "s".repeat(32),
  LOG_LEVEL: "silent",
  SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
});

function setup(services: Services, deps: IdentityDeps = {}) {
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const { checks, calls } = fakeServices(services);
  const make = (s: IdentityStore = store) =>
    createApp(config, {
      store: s,
      now: () => NOW,
      publish: (e) => void events.push(e),
      googleVerifier: async (t) => ({ email: t }),
      checks: {
        ...checks,
        bankAccountsComplete: async () => true,
        forwardingVerified: async () => true,
      },
      ...deps,
    });
  return { app: make(), make, store, events, calls };
}
type App = ReturnType<typeof setup>["app"];

async function account(app: App) {
  await app.inject({
    method: "POST",
    url: "/admin/allowlist",
    headers: { "x-user-role": "admin", "x-user-id": "admin-1" },
    payload: { email: "a@x.com" },
  });
  const res = await app.inject({
    method: "POST",
    url: "/auth/google",
    payload: { idToken: "a@x.com" },
  });
  const id = res.json().data.user.id as string;
  return { id, headers: { "x-user-id": id } };
}
type Headers = Record<string, string>;
const progress = async (app: App, headers: Headers) =>
  (await app.inject({ method: "GET", url: "/onboarding/progress", headers })).json().data;
const item = async (app: App, headers: Headers, step: string) =>
  (await progress(app, headers)).items.find((i: { step: string }) => i.step === step);
const finish = (app: App, headers: Headers) =>
  app.inject({ method: "POST", url: "/onboarding/finish", headers });
const postStep = (app: App, headers: Headers, step: string, skipped = false) =>
  app.inject({ method: "POST", url: "/onboarding/steps", headers, payload: { step, skipped } });
const putZone = (app: App, headers: Headers, value: string) =>
  app.inject({
    method: "PUT",
    url: "/settings",
    headers,
    payload: { key: "calendar.time_zone", value },
  });
const DEFAULT_ZONE = "Asia/Ho_Chi_Minh";
const ALL_GOOD: Services = {
  telegram: telegram(true),
  discord: discord(false),
  keys: keys({ valid: true }),
};

describe("connect_channel from notify", () => {
  it.each([
    ["Telegram", { telegram: telegram(true), discord: discord(false) }],
    ["Discord", { telegram: telegram(false), discord: discord(true) }],
    ["Discord while the Telegram read fails", { telegram: "down", discord: discord(true) }],
  ] as [string, Services][])("is done and checked for a linked %s bot", async (_, services) => {
    const { app, calls } = setup(services);
    const { id, headers } = await account(app);
    expect(await item(app, headers, "connect_channel")).toMatchObject({
      status: "done",
      checked: true,
    });
    expect(calls.every((c) => c.userId === id)).toBe(true);
  });

  it.each([
    ["no bot is linked", { telegram: telegram(false), discord: discord(false) }],
    ["notify cannot be reached", {}],
    ["one channel is unlinked and the other fails", { telegram: telegram(false) }],
    [
      "notify answers an error",
      {
        telegram: { status: 404, body: {} },
        discord: { status: 500, body: {} },
      },
    ],
    [
      "notify answers an unexpected shape",
      { telegram: { body: { linked: true } }, discord: { body: "x" } },
    ],
  ] as [string, Services][])("stays pending when %s", async (_, services) => {
    const { app } = setup(services);
    const { headers } = await account(app);
    // A recorded step must not stand in for the check.
    await postStep(app, headers, "connect_channel");
    expect((await item(app, headers, "connect_channel")).status).toBe("pending");
    expect((await progress(app, headers)).missing).toContain("connect_channel");
  });
});

describe("llm_key from ai", () => {
  it("is done and checked for a valid primary key", async () => {
    const { app } = setup({ keys: keys({ valid: true }) });
    const { headers } = await account(app);
    expect(await item(app, headers, "llm_key")).toMatchObject({ status: "done", checked: true });
  });

  it.each([
    ["there is no key", { keys: keys() }],
    ["the key was refused", { keys: keys({ valid: false }) }],
    ["only another role has a key", { keys: keys({ valid: true, role: "cheap" }) }],
    ["ai cannot be reached", {}],
    ["ai answers an error", { keys: { status: 503, body: { ok: false } } }],
  ] as [string, Services][])("stays pending when %s", async (_, services) => {
    const { app } = setup(services);
    const { headers } = await account(app);
    // Neither a recorded step nor an untested secret stored in identity counts.
    await postStep(app, headers, "llm_key");
    await app.inject({
      method: "PUT",
      url: "/secrets/llm_key",
      headers,
      payload: { value: "sk-never-tested" },
    });
    expect((await item(app, headers, "llm_key")).status).toBe("pending");
    expect((await progress(app, headers)).missing).toContain("llm_key");
  });

  it("is also what the checklist reports", async () => {
    const { app } = setup({ keys: keys({ valid: true }) });
    const { headers } = await account(app);
    const res = await app.inject({ method: "GET", url: "/onboarding/checklist", headers });
    expect(res.json().data.items).toContainEqual({
      step: "llm_key",
      status: "done",
      checked: true,
    });
  });
});

describe("time zone confirmation", () => {
  const grantCamera = (app: App, headers: Headers) =>
    app.inject({
      method: "POST",
      url: "/consents",
      headers,
      payload: { kind: "camera", textVersion: 1 },
    });
  async function allButZone(app: App, headers: Headers) {
    await grantCamera(app, headers);
    await postStep(app, headers, "receipt_email_commitment");
    await postStep(app, headers, "forwarding_confirmation");
    await postStep(app, headers, "sign_contract");
  }

  it("is missing and blocks finishing until confirmed", async () => {
    const { app, store } = setup(ALL_GOOD);
    const { id, headers } = await account(app);
    await allButZone(app, headers);
    expect((await item(app, headers, "time_zone")).status).toBe("pending");
    expect((await progress(app, headers)).missing).toEqual(["time_zone"]);
    const res = await finish(app, headers);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.missing).toEqual(["time_zone"]);
    expect((await store.findUserById(id))?.state).toBe("onboarding");
  });

  it.each([DEFAULT_ZONE, "Europe/Paris"])(
    "is done after the user saves %s, also after a restart",
    async (zone) => {
      const { app, make, events } = setup(ALL_GOOD);
      const { headers } = await account(app);
      await allButZone(app, headers);
      expect((await putZone(app, headers, zone)).statusCode).toBe(200);
      const restarted = make();
      expect((await item(restarted, headers, "time_zone")).status).toBe("done");
      // Consents are still held in memory, so the camera one is given again after a restart.
      await grantCamera(restarted, headers);
      expect((await finish(restarted, headers)).statusCode).toBe(200);
      const announced = events.filter(
        (e) =>
          e.type === "onboarding.step_completed" &&
          (e as EventEnvelope<"onboarding.step_completed">).payload.step === "time_zone",
      );
      expect(announced).toHaveLength(1);
      expect(parseEvent(announced[0]).success).toBe(true);
    },
  );

  it("is not confirmed by a refused zone, another setting or a skip", async () => {
    const { app } = setup(ALL_GOOD);
    const { headers } = await account(app);
    expect((await putZone(app, headers, "Mars/Base")).statusCode).toBe(400);
    await app.inject({
      method: "PUT",
      url: "/settings",
      headers,
      payload: { key: "routine.wake.time", value: "06:30" },
    });
    const skip = await postStep(app, headers, "time_zone", true);
    expect(skip.statusCode).toBe(400);
    expect(skip.json().error.code).toBe("identity.step_required");
    expect((await item(app, headers, "time_zone")).status).toBe("pending");
  });

  it("asks to retry when the confirmation cannot be announced", async () => {
    let down = true;
    const { app } = setup(ALL_GOOD, {
      publish: (e) => {
        if (down && e.type === "onboarding.step_completed") throw new Error("nats down");
      },
    });
    const { headers } = await account(app);
    const first = await putZone(app, headers, "Europe/Paris");
    expect(first.statusCode).toBe(503);
    expect((await item(app, headers, "time_zone")).status).toBe("pending");
    down = false;
    expect((await putZone(app, headers, "Europe/Paris")).statusCode).toBe(200);
    expect((await item(app, headers, "time_zone")).status).toBe("done");
  });

  it("records no setup step for an active account", async () => {
    const { app, store } = setup(ALL_GOOD);
    const { id, headers } = await account(app);
    const user = (await store.findUserById(id))!;
    await store.saveUser({ ...user, state: "active" });
    expect((await putZone(app, headers, "Europe/Paris")).statusCode).toBe(200);
    expect(await store.findOnboardingStep(id, "time_zone")).toBeUndefined();
  });
});
