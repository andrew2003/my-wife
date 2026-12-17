import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore, type IdentityDeps } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };
const ITEMS = ["receipt_email_commitment", "forwarding_confirmation"] as const;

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
type Headers = Record<string, string>;
type Item = { step: string; status: string; required: boolean };

async function account(app: App) {
  await app.inject({
    method: "POST",
    url: "/admin/allowlist",
    headers: ADMIN,
    payload: { email: "a@x.com" },
  });
  const res = await signIn(app);
  const id = res.json().data.user.id as string;
  return { id, headers: { "x-user-id": id } };
}
const signIn = (app: App) =>
  app.inject({ method: "POST", url: "/auth/google", payload: { idToken: "good:a@x.com" } });
const progress = async (app: App, headers: Headers) =>
  (await app.inject({ method: "GET", url: "/onboarding/progress", headers })).json().data;
const finish = (app: App, headers: Headers) =>
  app.inject({ method: "POST", url: "/onboarding/finish", headers });
const record = (app: App, headers: Headers, step: string, skipped = false) =>
  app.inject({
    method: "POST",
    url: "/onboarding/steps",
    headers,
    payload: { step, skipped },
  });
const item = async (app: App, headers: Headers, step: string) =>
  ((await progress(app, headers)).items as Item[]).find((i) => i.step === step);

/** Every required item except the two under test. */
async function completeOthers(app: App, headers: Headers) {
  await record(app, headers, "time_zone");
  await app.inject({
    method: "POST",
    url: "/consents",
    headers,
    payload: { kind: "camera", textVersion: 1 },
  });
  await record(app, headers, "sign_contract");
}

describe.each(ITEMS)("setup item %s", (step) => {
  it("is a required item, pending until recorded", async () => {
    const { app } = setup();
    const { headers } = await account(app);
    expect(await item(app, headers, step)).toMatchObject({ status: "pending", required: true });
    expect((await progress(app, headers)).missing).toContain(step);
  });

  it("shows done once recorded and announces it", async () => {
    const { app, events } = setup();
    const { headers } = await account(app);
    const res = await record(app, headers, step);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ step, skipped: false });
    expect(await item(app, headers, step)).toMatchObject({ status: "done" });
    expect((await progress(app, headers)).missing).not.toContain(step);
    const sent = events.filter((e) => e.type === "onboarding.step_completed");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toEqual({ step, skipped: false });
    expect(parseEvent(sent[0]).success).toBe(true);
  });

  it("blocks finishing while it is not recorded", async () => {
    const { app, store } = setup();
    const { id, headers } = await account(app);
    await completeOthers(app, headers);
    for (const other of ITEMS.filter((s) => s !== step)) await record(app, headers, other);
    const res = await finish(app, headers);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("identity.setup_incomplete");
    expect(res.json().error.missing).toEqual([step]);
    expect((await store.findUserById(id))?.state).toBe("onboarding");

    await record(app, headers, step);
    expect((await finish(app, headers)).statusCode).toBe(200);
    expect((await store.findUserById(id))?.state).toBe("active");
  });

  it("cannot be skipped, and a refused skip records nothing", async () => {
    const { app, store } = setup();
    const { id, headers } = await account(app);
    const res = await record(app, headers, step, true);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("identity.step_required");
    expect(await store.findOnboardingStep(id, step)).toBeUndefined();
    expect(await item(app, headers, step)).toMatchObject({ status: "pending" });
  });

  it("is not asked of an account that is already active", async () => {
    const { app, store } = setup();
    const { id, headers } = await account(app);
    // An account activated before the item existed.
    const user = (await store.findUserById(id))!;
    await store.saveUser({ ...user, state: "active" });
    const view = await progress(app, headers);
    expect(view.missing).toEqual([]);
    expect(view.resumeStep).toBeNull();
    expect((await signIn(app)).json().data.setup).toBeNull();
    expect((await finish(app, headers)).statusCode).toBe(200);
  });
});
