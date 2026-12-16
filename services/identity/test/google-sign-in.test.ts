import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, createMemoryStore } from "../src/index";
import { createFakeGoogleSignIn, createGoogleSignInFromEnv } from "../src/google-sign-in";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };

function setup() {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "info" });
  const logs: string[] = [];
  const logStream = new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    },
  });
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    logStream,
    now: () => NOW,
    googleSignIn: createFakeGoogleSignIn(),
  });
  return { app, store, logs };
}
type App = ReturnType<typeof setup>["app"];

const allow = (app: App, email: string) =>
  app.inject({ method: "POST", url: "/admin/allowlist", headers: ADMIN, payload: { email } });

function cookies(res: { headers: Record<string, unknown> }): string[] {
  const h = res.headers["set-cookie"];
  return Array.isArray(h) ? (h as string[]) : h ? [String(h)] : [];
}

/** Runs start, then the callback with what the fake provider returned. */
async function signIn(app: App, email: string, tweak?: (q: URLSearchParams) => void) {
  const start = await app.inject({ method: "GET", url: "/auth/google" });
  const target = new URL(String(start.headers.location), "http://x");
  const query = new URLSearchParams({ state: target.searchParams.get("state") ?? "" });
  query.set("code", `fake:${email}`);
  tweak?.(query);
  const oauth = cookies(start)
    .find((c) => c.startsWith("mw_oauth="))
    ?.split(";")[0];
  const cb = await app.inject({
    method: "GET",
    url: `/auth/google/callback?${query}`,
    headers: oauth ? { cookie: oauth } : {},
  });
  return { start, cb };
}

describe("GET /auth/google", () => {
  it("redirects to the provider with a fresh state and an mw_oauth cookie, no session", async () => {
    const { app } = setup();
    const a = await app.inject({ method: "GET", url: "/auth/google" });
    const b = await app.inject({ method: "GET", url: "/auth/google" });
    expect(a.statusCode).toBe(302);
    const sa = new URL(String(a.headers.location), "http://x").searchParams.get("state");
    const sb = new URL(String(b.headers.location), "http://x").searchParams.get("state");
    expect(sa).toBeTruthy();
    expect(sa).not.toBe(sb);
    const set = cookies(a);
    expect(set.some((c) => c.startsWith("mw_oauth=") && /HttpOnly/i.test(c))).toBe(true);
    expect(set.some((c) => c.startsWith("mw_session="))).toBe(false);
  });
});

describe("GET /auth/google with the Google credentials set", () => {
  it("redirects to Google with the callback address under webUrl", async () => {
    const app = createApp(loadConfig({ SESSION_SECRET: "s".repeat(32) }), {
      webUrl: "https://app.example.test",
      googleSignIn: createGoogleSignInFromEnv({
        GOOGLE_CLIENT_ID: "dummy",
        GOOGLE_CLIENT_SECRET: "dummy",
      }),
    });
    const res = await app.inject({ method: "GET", url: "/auth/google" });
    expect(res.statusCode).toBe(302);
    const target = new URL(String(res.headers.location));
    expect(target.origin).toBe("https://accounts.google.com");
    expect(target.searchParams.get("client_id")).toBe("dummy");
    expect(target.searchParams.get("redirect_uri")).toBe(
      "https://app.example.test/api/auth/google/callback",
    );
  });
});

describe("GET /auth/google without a provider", () => {
  it.each([
    [undefined, ""],
    ["https://app.example.test/", "https://app.example.test"],
  ])("redirects to the sign-in screen (web %s)", async (webUrl, base) => {
    const app = createApp(loadConfig({ SESSION_SECRET: "s".repeat(32) }), { webUrl });
    const res = await app.inject({ method: "GET", url: "/auth/google" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${base}/login?error=identity.sign_in_failed`);
    expect(cookies(res).some((c) => c.startsWith("mw_session="))).toBe(false);
  });
});

describe("GET /auth/google/callback", () => {
  it("signs in a listed active account and redirects to /", async () => {
    const { app, store } = setup();
    await allow(app, "a@x.com");
    const first = await signIn(app, "a@x.com");
    expect(first.cb.headers.location).toBe("/onboarding");
    const user = (await store.findUserByEmail("a@x.com"))!;
    await store.saveUser({ ...user, state: "active" });
    const second = await signIn(app, "a@x.com");
    expect(second.cb.statusCode).toBe(302);
    expect(second.cb.headers.location).toBe("/");
    const set = cookies(second.cb);
    const session = set.find((c) => c.startsWith("mw_session="));
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/SameSite=Lax/i);
    expect(session).toMatch(/Max-Age=\d+/);
    expect(set.find((c) => c.startsWith("mw_oauth="))).toMatch(/Max-Age=0/);
  });

  it("sends a listed address with no account to /onboarding with a session", async () => {
    const { app } = setup();
    await allow(app, "n@x.com");
    const { cb } = await signIn(app, "n@x.com");
    expect(cb.headers.location).toBe("/onboarding");
    expect(cookies(cb).some((c) => c.startsWith("mw_session="))).toBe(true);
  });

  it("refuses an unlisted address and creates no account or session", async () => {
    const { app, store } = setup();
    const { cb } = await signIn(app, "u@x.com");
    expect(cb.headers.location).toBe("/login?error=identity.not_allowed");
    expect(cookies(cb).some((c) => c.startsWith("mw_session="))).toBe(false);
    expect(await store.findUserByEmail("u@x.com")).toBeUndefined();
  });

  it("reports a suspended account", async () => {
    const { app, store } = setup();
    await allow(app, "s@x.com");
    await signIn(app, "s@x.com");
    const user = (await store.findUserByEmail("s@x.com"))!;
    await store.saveUser({ ...user, state: "suspended" });
    const { cb } = await signIn(app, "s@x.com");
    expect(cb.headers.location).toBe("/login?error=identity.account_unavailable");
    expect(cookies(cb).some((c) => c.startsWith("mw_session="))).toBe(false);
  });

  it.each([
    ["bad state", (q: URLSearchParams) => q.set("state", "other"), "identity.sign_in_failed"],
    [
      "access_denied",
      (q: URLSearchParams) => {
        q.delete("code");
        q.set("error", "access_denied");
      },
      "identity.sign_in_cancelled",
    ],
    [
      "failed exchange",
      (q: URLSearchParams) => q.set("code", "fake-fail"),
      "identity.sign_in_failed",
    ],
    ["missing code", (q: URLSearchParams) => q.delete("code"), "identity.sign_in_failed"],
  ])("%s: no session and a sign-in code", async (_name, tweak, code) => {
    const { app } = setup();
    await allow(app, "a@x.com");
    const { cb } = await signIn(app, "a@x.com", tweak);
    expect(cb.headers.location).toBe(`/login?error=${code}`);
    expect(cookies(cb).some((c) => c.startsWith("mw_session="))).toBe(false);
  });

  it("fails without the mw_oauth cookie", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/auth/google/callback?state=s&code=fake:a@x.com",
    });
    expect(res.headers.location).toBe("/login?error=identity.sign_in_failed");
  });

  it("never puts the code or the session token in logs, bodies or the location", async () => {
    const { app, logs } = setup();
    await allow(app, "a@x.com");
    const { cb } = await signIn(app, "a@x.com");
    const token = cookies(cb)
      .find((c) => c.startsWith("mw_session="))!
      .split(";")[0]!
      .slice("mw_session=".length);
    const all = logs.join("\n");
    expect(all).not.toContain("fake:a@x.com");
    expect(all).not.toContain(token);
    expect(cb.body).not.toContain(token);
    expect(String(cb.headers.location)).not.toContain(token);
    expect(String(cb.headers.location)).not.toContain("code=");
  });
});

describe("provider configuration", () => {
  it("refuses the fake provider in production", () => {
    expect(() =>
      createGoogleSignInFromEnv({ GOOGLE_SIGN_IN: "fake", NODE_ENV: "production" }),
    ).toThrow(/fake/i);
  });
  it("allows the fake provider outside production", () => {
    expect(createGoogleSignInFromEnv({ GOOGLE_SIGN_IN: "fake", NODE_ENV: "test" })).toBeDefined();
  });
  it("is unconfigured without credentials", () => {
    expect(createGoogleSignInFromEnv({ NODE_ENV: "test" })).toBeUndefined();
  });
});
