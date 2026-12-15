import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, type IdentityDeps } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };

function setup(extra: Partial<IdentityDeps> = {}) {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
  const clock = { now: NOW };
  const app = createApp(config, {
    now: () => clock.now,
    googleVerifier: async (idToken) =>
      idToken.startsWith("good:") ? { email: idToken.slice(5) } : null,
    ...extra,
  });
  return { app, clock };
}

async function allow(app: ReturnType<typeof setup>["app"], email: string) {
  return app.inject({
    method: "POST",
    url: "/admin/allowlist",
    headers: ADMIN,
    payload: { email },
  });
}

describe("Google sign-in", () => {
  it("rejects an email that is not on the allowlist", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:x@x.com" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("identity.not_allowed");
  });

  it("signs up a listed email, then lets the user sign in again", async () => {
    const { app } = setup();
    await allow(app, "a@x.com");
    const first = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:a@x.com" },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().data.user.email).toBe("a@x.com");
    expect(first.json().data.expiresAt).toBe("2026-01-31T00:00:00.000Z");
    const second = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:a@x.com" },
    });
    expect(second.statusCode).toBe(200);
  });

  it("honours identity.session_ttl_days", async () => {
    const { app } = setup({ settings: { "identity.session_ttl_days": 2 } });
    await allow(app, "a@x.com");
    const res = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:a@x.com" },
    });
    expect(res.json().data.expiresAt).toBe("2026-01-03T00:00:00.000Z");
  });
});

describe("sessions", () => {
  it("validates an issued session token and rejects a tampered one", async () => {
    const { app } = setup();
    await allow(app, "a@x.com");
    const login = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:a@x.com" },
    });
    const { sessionToken } = login.json().data;
    const ok = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: sessionToken },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.user.email).toBe("a@x.com");
    const bad = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: sessionToken.slice(0, -2) + "xx" },
    });
    expect(bad.statusCode).toBe(401);
  });

  it("bootstraps the configured admin email without an allowlist entry", async () => {
    const { app } = setup({ bootstrapAdminEmail: "root@x.com" });
    const res = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:root@x.com" },
    });
    expect(res.json().data.user.role).toBe("admin");
  });
});

describe("sign-out", () => {
  async function signIn(app: ReturnType<typeof setup>["app"]) {
    await allow(app, "a@x.com");
    const res = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "good:a@x.com" },
    });
    return res.json().data.sessionToken as string;
  }
  const verify = (app: ReturnType<typeof setup>["app"], token: string) =>
    app.inject({ method: "POST", url: "/sessions/verify", payload: { token } });

  it("ends the session server-side so it no longer verifies", async () => {
    const { app } = setup();
    const token = await signIn(app);
    expect((await verify(app, token)).statusCode).toBe(200);
    const out = await app.inject({ method: "POST", url: "/auth/sign-out", payload: { token } });
    expect(out.statusCode).toBe(204);
    expect((await verify(app, token)).statusCode).toBe(401);
  });

  it("answers 204 for a missing, malformed or already ended session", async () => {
    const { app } = setup();
    const token = await signIn(app);
    for (const payload of [{}, { token: "junk" }, { token }, { token }]) {
      const res = await app.inject({ method: "POST", url: "/auth/sign-out", payload });
      expect(res.statusCode).toBe(204);
    }
  });
});
