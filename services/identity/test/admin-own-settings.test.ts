import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { SettingKey } from "@my-wife/contracts";
import { createApp, createMemoryStore, type IdentityDeps } from "../src/index";
import { PLATFORM_SETTINGS_ID } from "../src/store";

// Wired like main.ts: no start-up `settings`, so only the store can change identity's own values.

const NOW = new Date("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const ROOT = "root@x.com";
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1", "x-session-fresh": "true" };

function setup(extra: Partial<IdentityDeps> = {}) {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
  const clock = { now: NOW };
  const store = createMemoryStore();
  const broken = { settings: false };
  const read = store.getSettingOverrides.bind(store);
  store.getSettingOverrides = async (userId) => {
    if (broken.settings && userId === PLATFORM_SETTINGS_ID) throw new Error("read failed");
    return read(userId);
  };
  const app = createApp(config, {
    store,
    now: () => clock.now,
    bootstrapAdminEmail: ROOT,
    googleVerifier: async (idToken) => ({ email: idToken }),
    ...extra,
  });
  const change = (key: SettingKey, value: unknown) =>
    app.inject({ method: "PUT", url: "/settings", headers: ADMIN, payload: { key, value } });
  /** Writes a row directly, as an older or damaged database could hold it. */
  const corrupt = (key: SettingKey, value: unknown) =>
    store.saveSetting(PLATFORM_SETTINGS_ID, key, value, {
      id: key,
      userId: PLATFORM_SETTINGS_ID,
      actorId: "admin-1",
      key,
      before: null,
      after: value,
      at: NOW.toISOString(),
    });
  const signIn = (email = ROOT) =>
    app.inject({ method: "POST", url: "/auth/google", payload: { idToken: email } });
  const add = (email: string) =>
    app.inject({ method: "POST", url: "/admin/allowlist", headers: ADMIN, payload: { email } });
  const token = async () => (await signIn()).json().data.sessionToken as string;
  const freshAfter = async (sessionToken: string, minutes: number) => {
    clock.now = new Date(NOW.getTime() + minutes * MINUTE);
    const res = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: sessionToken },
    });
    expect(res.statusCode).toBe(200);
    return res.json().data.fresh as boolean;
  };
  return { app, broken, change, corrupt, signIn, add, token, freshAfter };
}

describe("stored identity.max_users", () => {
  it("caps the allowlist at the value the admin saved", async () => {
    const { change, add } = setup();
    expect((await change("identity.max_users", 1)).statusCode).toBe(200);
    expect((await add("a@x.com")).statusCode).toBe(201);
    const refused = await add("b@x.com");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("identity.user_limit_reached");
    await change("identity.max_users", 2);
    expect((await add("b@x.com")).statusCode).toBe(201);
  });

  it("wins over the start-up value", async () => {
    const { change, add } = setup({ settings: { "identity.max_users": 50 } });
    await change("identity.max_users", 1);
    await add("a@x.com");
    expect((await add("b@x.com")).statusCode).toBe(403);
  });

  it.each([["many"], [0], [-3], [1.5], [null]])(
    "falls back to the default when the stored value is %j",
    async (value) => {
      const { corrupt, add } = setup();
      await corrupt("identity.max_users", value);
      expect((await add("a@x.com")).statusCode).toBe(201);
      expect((await add("b@x.com")).statusCode).toBe(201);
    },
  );

  it("falls back to the default when the value cannot be read", async () => {
    const { broken, add } = setup();
    broken.settings = true;
    expect((await add("a@x.com")).statusCode).toBe(201);
  });
});

describe("stored identity.session_ttl_days", () => {
  it("sets the lifetime of sessions issued after the change", async () => {
    const { change, signIn } = setup();
    await change("identity.session_ttl_days", 2);
    expect((await signIn()).json().data.expiresAt).toBe("2026-01-03T00:00:00.000Z");
  });

  it.each([["forever"], [0], [-1], [2.5]])(
    "falls back to the default when the stored value is %j",
    async (value) => {
      const { corrupt, signIn } = setup();
      await corrupt("identity.session_ttl_days", value);
      expect((await signIn()).json().data.expiresAt).toBe("2026-01-31T00:00:00.000Z");
    },
  );

  it("falls back to the default when the value cannot be read", async () => {
    const { broken, signIn } = setup();
    broken.settings = true;
    expect((await signIn()).json().data.expiresAt).toBe("2026-01-31T00:00:00.000Z");
  });

  it("keeps sign-in working when the stored value is beyond any date", async () => {
    const { change, signIn } = setup();
    await change("identity.session_ttl_days", 1_000_000_000_000);
    const res = await signIn();
    expect(res.statusCode).toBe(200);
    expect(res.json().data.expiresAt).toBe("9999-12-31T00:00:00.000Z");
  });
});

describe("stored admin.fresh_session_minutes", () => {
  it("decides freshness, also for sessions already open", async () => {
    const { change, token, freshAfter } = setup();
    const session = await token();
    expect(await freshAfter(session, 10)).toBe(true);
    await change("admin.fresh_session_minutes", 5);
    expect(await freshAfter(session, 5)).toBe(true);
    expect(await freshAfter(session, 6)).toBe(false);
    await change("admin.fresh_session_minutes", 120);
    expect(await freshAfter(session, 90)).toBe(true);
  });

  it.each([["always"], [0], [-5]])(
    "falls back to the default when the stored value is %j",
    async (value) => {
      const { corrupt, token, freshAfter } = setup();
      await corrupt("admin.fresh_session_minutes", value);
      const session = await token();
      expect(await freshAfter(session, 30)).toBe(true);
      expect(await freshAfter(session, 31)).toBe(false);
    },
  );

  it("treats every session as stale when the value cannot be read", async () => {
    const { change, broken, token, freshAfter } = setup();
    await change("admin.fresh_session_minutes", 5);
    const session = await token();
    broken.settings = true;
    expect(await freshAfter(session, 0)).toBe(false);
  });
});
