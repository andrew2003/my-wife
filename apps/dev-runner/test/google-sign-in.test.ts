import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp as createGateway } from "@my-wife/gateway";
import { createMemoryStore } from "@my-wife/identity";
import { createDemoWorld, DEMO_USER_EMAIL, resetDemoState } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";
import { signInDeps } from "../src/sign-in";

const config = loadConfig({ SESSION_SECRET: "s".repeat(40), LOG_LEVEL: "silent" });
const WEB = "http://127.0.0.1:3100";
const DEMO = { DEMO_LOGIN: "1", WEB_URL: WEB };
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

async function start(env: Record<string, string | undefined>) {
  const store = createMemoryStore();
  await resetDemoState({ store, world: createDemoWorld(), now: new Date() });
  runner = await startAll(config, { ephemeralPorts: true, env, identity: { store } });
  return runner.urls.identity;
}

/** The same flow as a browser sees it: through the gateway, keeping its cookies. */
async function signInThroughGateway() {
  const { identity, budget, schedule, rules } = runner!.urls;
  const upstreams = { identity, budget, schedule, rules };
  const gateway = await createGateway(config, {}, { upstreams });
  const begin = await gateway.inject({ method: "GET", url: "/api/auth/google" });
  const target = new URL(String(begin.headers.location), WEB);
  const cookie = String([begin.headers["set-cookie"]].flat()[0]).split(";")[0]!;
  const done = await gateway.inject({
    method: "GET",
    url: `${target.pathname}${target.search}`,
    headers: { cookie },
  });
  const cookies = [done.headers["set-cookie"] ?? []].flat();
  const session = cookies.find((c) => c.startsWith("mw_session="))?.split(";")[0];
  const me = session
    ? await gateway.inject({ method: "GET", url: "/api/me", headers: { cookie: session } })
    : undefined;
  await gateway.close();
  return { done, cookies, me };
}

/** Start, then the callback the provider points at, against identity itself. */
async function signIn(identity: string) {
  const begin = await fetch(`${identity}/auth/google`, { redirect: "manual" });
  const target = new URL(begin.headers.get("location") ?? "", WEB);
  const cookie = (begin.headers.get("set-cookie") ?? "").split(";")[0]!;
  const done = await fetch(`${identity}/auth/google/callback${target.search}`, {
    redirect: "manual",
    headers: { cookie },
  });
  return { begin, target, done };
}

describe("Google sign-in in the dev runner", () => {
  it.each([
    ["demo", DEMO],
    ["e2e", { E2E_SEED_SESSION: "1", WEB_URL: WEB }],
  ])("%s mode redirects through the fake provider to the web app", async (_name, env) => {
    const identity = await start(env);
    const { begin, target } = await signIn(identity);
    expect(begin.status).toBe(302);
    expect(`${target.origin}${target.pathname}`).toBe(`${WEB}/api/auth/google/callback`);
    expect(target.searchParams.get("code")).toBe(`fake:${DEMO_USER_EMAIL}`);
  });

  it("signs the seeded demo user in and redirects to /", async () => {
    const { done } = await signIn(await start(DEMO));
    expect(done.headers.get("location")).toBe(`${WEB}/`);
    expect(done.headers.get("set-cookie")).toContain("mw_session=");
  });

  it("completes through the gateway: redirect, session cookie and a usable session", async () => {
    await start(DEMO);
    const { done, cookies, me } = await signInThroughGateway();
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe(`${WEB}/`);
    expect(cookies.find((c) => c.startsWith("mw_session="))).toMatch(/HttpOnly/);
    expect(cookies.find((c) => c.startsWith("mw_oauth="))).toMatch(/Max-Age=0/);
    expect(me?.json().data.user.email).toBe(DEMO_USER_EMAIL);
  });

  it("refuses an unlisted address through the gateway", async () => {
    await start({ ...DEMO, GOOGLE_FAKE_EMAIL: "stranger@example.test" });
    const { done, me } = await signInThroughGateway();
    expect(done.headers.location).toBe(`${WEB}/login?error=identity.not_allowed`);
    expect(me).toBeUndefined();
  });

  it("refuses an address that is not on the allowlist", async () => {
    const { done } = await signIn(
      await start({ ...DEMO, GOOGLE_FAKE_EMAIL: "stranger@example.test" }),
    );
    expect(done.headers.get("location")).toBe(`${WEB}/login?error=identity.not_allowed`);
  });

  it("passes the first admin address to identity", async () => {
    const admin = "admin@example.test";
    const { done } = await signIn(
      await start({ ...DEMO, GOOGLE_FAKE_EMAIL: admin, ADMIN_EMAIL: admin }),
    );
    expect(done.headers.get("location")).toBe(`${WEB}/onboarding`);
  });

  it("redirects to the sign-in screen when no provider is configured", async () => {
    const identity = await start({ WEB_URL: WEB });
    const res = await fetch(`${identity}/auth/google`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${WEB}/login?error=identity.sign_in_failed`);
  });
});

describe("signInDeps", () => {
  it.each([
    ["nothing set", {}],
    ["demo flag off", { DEMO_LOGIN: "0", E2E_SEED_SESSION: "0" }],
    ["production with a demo flag", { DEMO_LOGIN: "1", NODE_ENV: "production" }],
  ])("%s: no provider by default", (_name, env) => {
    expect(signInDeps(env).googleSignIn).toBeUndefined();
  });

  it("refuses an explicit fake provider in production", () => {
    expect(() => signInDeps({ GOOGLE_SIGN_IN: "fake", NODE_ENV: "production" })).toThrow(/fake/);
  });
});
