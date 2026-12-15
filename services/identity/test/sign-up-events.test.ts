import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };

function setup() {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => void events.push(e),
    googleVerifier: async (t) => (t.startsWith("good:") ? { email: t.slice(5) } : null),
  });
  return { app, store, events };
}

type App = ReturnType<typeof setup>["app"];

const allow = (app: App, email: string) =>
  app.inject({ method: "POST", url: "/admin/allowlist", headers: ADMIN, payload: { email } });

const signIn = (app: App, email: string) =>
  app.inject({ method: "POST", url: "/auth/google", payload: { idToken: `good:${email}` } });

describe("persisted sessions", () => {
  it("stores the session and rejects it once revoked", async () => {
    const { app, store } = setup();
    await allow(app, "a@x.com");
    const res = await signIn(app, "a@x.com");
    const user = (await store.findUserByEmail("a@x.com"))!;
    const sessions = await store.listSessions(user.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.expiresAt).toBe(res.json().data.expiresAt);
    await store.revokeSession(sessions[0]!.id, NOW.toISOString());
    const verify = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: res.json().data.sessionToken },
    });
    expect(verify.statusCode).toBe(401);
  });

  it("never stores the raw session token", async () => {
    const { app, store } = setup();
    await allow(app, "a@x.com");
    const res = await signIn(app, "a@x.com");
    const user = (await store.findUserByEmail("a@x.com"))!;
    const stored = JSON.stringify(await store.listSessions(user.id));
    expect(stored).not.toContain(res.json().data.sessionToken);
  });
});
