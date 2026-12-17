import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { FinishSetupResponseSchema, parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore, type IdentityDeps } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };

function setup(deps: IdentityDeps = {}) {
  const config = loadConfig({
    SESSION_SECRET: "s".repeat(32),
    LOG_LEVEL: "silent",
    SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => void events.push(e),
    googleVerifier: async (t) => (t.startsWith("good:") ? { email: t.slice(5) } : null),
    checks: {
      channelLinked: async () => true,
      llmKeyValid: async () => true,
      bankAccountsComplete: async () => true,
      forwardingVerified: async () => true,
    },
    ...deps,
  });
  return { app, store, events };
}
type App = ReturnType<typeof setup>["app"];

async function account(app: App) {
  await app.inject({
    method: "POST",
    url: "/admin/allowlist",
    headers: ADMIN,
    payload: { email: "a@x.com" },
  });
  const res = await signIn(app);
  return {
    id: res.json().data.user.id as string,
    headers: { "x-user-id": res.json().data.user.id },
  };
}
const signIn = (app: App) =>
  app.inject({ method: "POST", url: "/auth/google", payload: { idToken: "good:a@x.com" } });
const progress = (app: App, headers: Record<string, string>) =>
  app.inject({ method: "GET", url: "/onboarding/progress", headers });
const finish = (app: App, headers: Record<string, string>) =>
  app.inject({ method: "POST", url: "/onboarding/finish", headers });
const step = (app: App, headers: Record<string, string>, name: string, skipped = false) =>
  app.inject({
    method: "POST",
    url: "/onboarding/steps",
    headers,
    payload: { step: name, skipped },
  });
const confirmZone = (app: App, headers: Record<string, string>) => step(app, headers, "time_zone");
async function recordBankMailItems(app: App, headers: Record<string, string>) {
  await step(app, headers, "receipt_email_commitment");
  await step(app, headers, "forwarding_confirmation");
}

async function completeRequired(app: App, headers: Record<string, string>) {
  await confirmZone(app, headers);
  await recordBankMailItems(app, headers);
  await app.inject({
    method: "POST",
    url: "/consents",
    headers,
    payload: { kind: "camera", textVersion: 1 },
  });
  await step(app, headers, "sign_contract");
}

describe("setup progress", () => {
  it("marks each item required or optional and names the first incomplete one", async () => {
    const { app } = setup();
    const { headers } = await account(app);
    const res = await progress(app, headers);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    const required = Object.fromEntries(
      data.items.map((i: { step: string; required: boolean }) => [i.step, i.required]),
    );
    expect(required).toMatchObject({
      tour: false,
      qa_templates: false,
      connect_channel: true,
      llm_key: true,
      time_zone: true,
      notifications_camera_install: true,
      receipt_email_commitment: true,
      forwarding_confirmation: true,
      mail_forwarding: true,
      bank_accounts: true,
      sign_contract: true,
    });
    expect(data.resumeStep).toBe("tour");
    expect(data.state).toBe("onboarding");
  });

  it("requires a verified user id", async () => {
    const { app } = setup();
    expect((await progress(app, {})).statusCode).toBe(401);
    expect((await finish(app, {})).statusCode).toBe(401);
  });
});

describe("finishing setup", () => {
  it("stays onboarding and names the missing required items", async () => {
    const { app, store, events } = setup();
    const { id, headers } = await account(app);
    const res = await finish(app, headers);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("identity.setup_incomplete");
    expect(res.json().error.missing).toEqual(
      expect.arrayContaining(["time_zone", "notifications_camera_install", "sign_contract"]),
    );
    expect((await store.findUserById(id))?.state).toBe("onboarding");
    expect(events.some((e) => e.type === "onboarding.completed")).toBe(false);
  });

  it("refuses to skip a required item, so a skip cannot lock the account", async () => {
    const { app, store } = setup();
    const { id, headers } = await account(app);
    await confirmZone(app, headers);
    await recordBankMailItems(app, headers);
    const skip = await step(app, headers, "sign_contract", true);
    expect(skip.statusCode).toBe(400);
    expect(skip.json().error.code).toBe("identity.step_required");
    await app.inject({
      method: "POST",
      url: "/consents",
      headers,
      payload: { kind: "camera", textVersion: 1 },
    });
    await step(app, headers, "sign_contract");
    expect((await finish(app, headers)).statusCode).toBe(200);
    expect((await store.findUserById(id))?.state).toBe("active");
  });

  it("fails closed when a required check is unwired or throws", async () => {
    for (const checks of [
      {},
      {
        llmKeyValid: async () => true,
        channelLinked: async () => {
          throw new Error("notify down");
        },
        bankAccountsComplete: async () => true,
        forwardingVerified: async () => true,
      },
    ]) {
      const { app, store } = setup({ checks });
      const { id, headers } = await account(app);
      await completeRequired(app, headers);
      // A recorded step must not stand in for a real check.
      await step(app, headers, "connect_channel");
      await step(app, headers, "mail_forwarding");
      const res = await finish(app, headers);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.missing).toContain("connect_channel");
      expect((await store.findUserById(id))?.state).toBe("onboarding");
    }
  });

  it("activates the account and emits onboarding.completed once", async () => {
    const { app, store, events } = setup();
    const { id, headers } = await account(app);
    await completeRequired(app, headers);
    const res = await finish(app, headers);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.state).toBe("active");
    expect((await store.findUserById(id))?.state).toBe("active");
    const done = events.filter((e) => e.type === "onboarding.completed");
    expect(done).toHaveLength(1);
    expect(parseEvent(done[0]).success).toBe(true);
    expect(events.some((e) => e.type === "user.activated")).toBe(true);
    const again = await finish(app, headers);
    expect(again.statusCode).toBe(200);
    expect(events.filter((e) => e.type === "onboarding.completed")).toHaveLength(1);
  });

  it("stays onboarding when the event cannot be published, then completes on retry", async () => {
    let down = true;
    const events: EventEnvelope[] = [];
    const { app, store } = setup({
      publish: (e) => {
        if (down && e.type === "onboarding.completed") throw new Error("nats down");
        events.push(e);
      },
    });
    const { id, headers } = await account(app);
    await completeRequired(app, headers);
    expect((await finish(app, headers)).statusCode).toBe(503);
    expect((await store.findUserById(id))?.state).toBe("onboarding");
    down = false;
    expect((await finish(app, headers)).statusCode).toBe(200);
    expect(events.filter((e) => e.type === "onboarding.completed")).toHaveLength(1);
  });
});

describe("signing in again", () => {
  it("resumes at the first incomplete step before the account is active", async () => {
    const { app } = setup();
    const { headers } = await account(app);
    expect((await signIn(app)).json().data.setup.resumeStep).toBe("tour");
    await step(app, headers, "tour", true);
    await step(app, headers, "qa_templates", true);
    expect((await signIn(app)).json().data.setup.resumeStep).toBe("time_zone");
  });

  it("does not show setup for an active account", async () => {
    const { app } = setup();
    const { headers } = await account(app);
    await completeRequired(app, headers);
    await finish(app, headers);
    const res = await signIn(app);
    expect(res.json().data.user.state).toBe("active");
    expect(res.json().data.setup).toBeNull();
    const view = await progress(app, headers);
    expect(view.json().data.resumeStep).toBeNull();
  });
});

describe("finish setup contract (ADR 0077)", () => {
  it("answers state active in the contract shape once every required item is done", async () => {
    const { app } = setup();
    const { headers } = await account(app);
    await completeRequired(app, headers);
    const res = await finish(app, headers);
    expect(res.statusCode).toBe(200);
    expect(FinishSetupResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { state: "active" },
    });
  });

  it("names the missing items in the same contract shape", async () => {
    const { app } = setup();
    const { headers } = await account(app);
    await confirmZone(app, headers);
    await recordBankMailItems(app, headers);
    const res = await finish(app, headers);
    expect(res.statusCode).toBe(409);
    const body = FinishSetupResponseSchema.parse(res.json());
    expect(body).toEqual(res.json());
    expect(body).toMatchObject({ ok: false, error: { code: "identity.setup_incomplete" } });
    expect(!body.ok && body.error.missing).toEqual(
      expect.arrayContaining(["notifications_camera_install", "sign_contract"]),
    );
  });
});
