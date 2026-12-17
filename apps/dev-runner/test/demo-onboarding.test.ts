import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp as createGateway } from "@my-wife/gateway";
import { createMemoryStore, type IdentityStore } from "@my-wife/identity";
import { prepareDemoLogin, type DemoLogin } from "../src/demo-login";
import { DEMO_ONBOARDING_EMAIL, DEMO_ONBOARDING_USER_ID } from "../src/demo-onboarding";
import { startAll, type Runner } from "../src/runner";

const DEMO_STATE_FILE = join(mkdtempSync(join(tmpdir(), "demo-onboarding-")), "state.json");
const SECRET = "s".repeat(40);
const now = new Date("2026-11-27T03:00:00Z");
const env = { DEMO_LOGIN: "1", WEB_URL: "http://localhost:3000", DEMO_STATE_FILE };
let runner: Runner | undefined;
let login: DemoLogin | undefined;

afterEach(async () => {
  await login?.stop();
  login = undefined;
  await runner?.stop();
  runner = undefined;
});

async function start(store: IdentityStore) {
  await login?.stop();
  login = await prepareDemoLogin({ env, store, secret: SECRET, now, port: 0 });
  return login!;
}

describe("onboarding demo account", () => {
  it("is seeded in state onboarding with no steps recorded and locale vi", async () => {
    const store = createMemoryStore();
    await start(store);
    const user = await store.findUserById(DEMO_ONBOARDING_USER_ID);
    expect(user).toMatchObject({
      email: DEMO_ONBOARDING_EMAIL,
      state: "onboarding",
      role: "user",
      locale: "vi",
    });
    expect(await store.listOnboardingSteps(DEMO_ONBOARDING_USER_ID)).toEqual([]);
    expect(await store.findAllowlistEntry(DEMO_ONBOARDING_EMAIL)).toBeDefined();
  });

  it("is put back to the start of setup when seeded again", async () => {
    const store = createMemoryStore();
    await start(store);
    const user = (await store.findUserById(DEMO_ONBOARDING_USER_ID))!;
    await store.saveUser({ ...user, state: "active", locale: "en" });
    await store.saveOnboardingStep({
      userId: DEMO_ONBOARDING_USER_ID,
      step: "llm_key",
      skipped: false,
      completedAt: now.toISOString(),
      eventAt: now.toISOString(),
    });
    await start(store);
    expect(await store.findUserById(DEMO_ONBOARDING_USER_ID)).toMatchObject({
      email: DEMO_ONBOARDING_EMAIL,
      state: "onboarding",
      locale: "vi",
    });
    expect(await store.listOnboardingSteps(DEMO_ONBOARDING_USER_ID)).toEqual([]);
  });

  it("signs in at /demo-login/onboarding and lands on the setup screen", async () => {
    const store = createMemoryStore();
    const { url } = await start(store);
    const res = await fetch(`${url}/demo-login/onboarding`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://localhost:3000/onboarding");
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toMatch(/^mw_session=/);

    const config = loadConfig({ SESSION_SECRET: SECRET, LOG_LEVEL: "silent" });
    runner = await startAll(config, { ephemeralPorts: true, identity: { store } });
    const { identity, budget, schedule, rules } = runner.urls;
    const gateway = await createGateway(
      config,
      {},
      { upstreams: { identity, budget, schedule, rules } },
    );
    const me = await gateway.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    await gateway.close();
    expect(me.statusCode).toBe(200);
    expect(me.json().data.user).toMatchObject({
      email: DEMO_ONBOARDING_EMAIL,
      state: "onboarding",
    });
  });
});
