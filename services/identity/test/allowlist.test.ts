import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore, type IdentityDeps } from "../src/index";

const NOW = new Date("2026-01-01T00:00:00Z");
const ADMIN = { "x-user-role": "admin", "x-user-id": "admin-1" };
const USER = { "x-user-role": "user", "x-user-id": "u1" };

function setup(extra: Partial<IdentityDeps> = {}) {
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
  const events: EventEnvelope[] = [];
  const store = createMemoryStore();
  const app = createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => void events.push(e),
    googleVerifier: async (t) => (t.startsWith("good:") ? { email: t.slice(5) } : null),
    ...extra,
  });
  const add = (email: string, headers: Record<string, string> = ADMIN) =>
    app.inject({ method: "POST", url: "/admin/allowlist", headers, payload: { email } });
  const remove = (email: string) =>
    app.inject({
      method: "DELETE",
      url: `/admin/allowlist/${encodeURIComponent(email)}`,
      headers: ADMIN,
    });
  const signIn = (email: string) =>
    app.inject({ method: "POST", url: "/auth/google", payload: { idToken: `good:${email}` } });
  const types = (t: string) => events.filter((e) => e.type === t);
  return { app, store, events, add, remove, signIn, types };
}

describe("sign-in against the allowlist", () => {
  it("refuses an address that is not listed and creates no account", async () => {
    const { signIn, store, types } = setup();
    const res = await signIn("stranger@gmail.com");
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ ok: false, error: { code: "identity.not_allowed" } });
    expect(await store.findUserByEmail("stranger@gmail.com")).toBeUndefined();
    expect(await store.countUsers()).toBe(0);
    expect(types("user.allowed")).toHaveLength(0);
    expect(types("user.activated")).toHaveLength(0);
  });

  it("still rejects an invalid Google token", async () => {
    const res = await setup().app.inject({
      method: "POST",
      url: "/auth/google",
      payload: { idToken: "bad" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("creates an onboarding account for a listed non-gmail address, with default settings", async () => {
    const { add, signIn, store, app, types } = setup();
    await add("Mai@Example.org");
    const res = await signIn("mai@example.org");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.user).toMatchObject({
      email: "mai@example.org",
      state: "onboarding",
      role: "user",
    });
    const user = (await store.findUserByEmail("mai@example.org"))!;
    expect(await store.getSettingOverrides(user.id)).toEqual({});
    const settings = await app.inject({
      method: "GET",
      url: "/settings",
      headers: { "x-user-id": user.id },
    });
    expect(settings.json().data.values["budget.cycle_weeks"]).toBe(4);
    const allowed = types("user.allowed");
    expect(allowed).toHaveLength(1);
    expect(allowed[0]!.userId).toBe(user.id);
    expect(parseEvent(allowed[0]).success).toBe(true);
    // Activation waits for the end of first-time setup, not for sign-in.
    expect(types("user.activated")).toHaveLength(0);
  });

  it("lets an onboarding user use the session and resume on the next sign-in", async () => {
    const { add, signIn, app, types, store } = setup();
    await add("a@gmail.com");
    const first = await signIn("a@gmail.com");
    const verify = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: first.json().data.sessionToken },
    });
    expect(verify.statusCode).toBe(200);
    const again = await signIn("a@gmail.com");
    expect(again.json().data.user.state).toBe("onboarding");
    expect(again.json().data.expiresAt).toBe("2026-01-31T00:00:00.000Z");
    expect(await store.countUsers()).toBe(1);
    expect(types("user.allowed")).toHaveLength(1);
  });

  it("makes the first admin an allowlist entry and an admin account", async () => {
    const { signIn, app } = setup({ bootstrapAdminEmail: "Root@x.com" });
    const res = await signIn("root@x.com");
    expect(res.json().data.user).toMatchObject({ role: "admin", state: "onboarding" });
    const list = await app.inject({ method: "GET", url: "/admin/allowlist", headers: ADMIN });
    expect(list.json().data.entries.map((e: { email: string }) => e.email)).toEqual(["root@x.com"]);
  });

  it("refuses a suspended account", async () => {
    const { add, signIn, remove } = setup();
    await add("a@gmail.com");
    await signIn("a@gmail.com");
    await remove("a@gmail.com");
    const res = await signIn("a@gmail.com");
    expect(res.statusCode).toBe(403);
  });
});

describe("allowlist admin API", () => {
  it("is admin only", async () => {
    const { app, add } = setup();
    expect((await add("a@gmail.com", USER)).statusCode).toBe(403);
    expect((await add("a@gmail.com", {})).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/admin/allowlist", headers: USER })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "DELETE", url: "/admin/allowlist/a%40gmail.com", headers: USER }))
        .statusCode,
    ).toBe(403);
  });

  it("adds a normalised address once, emits allowlist.added and audits it", async () => {
    const { add, app, types } = setup();
    const res = await add("  A@Gmail.com ");
    expect(res.statusCode).toBe(201);
    expect(res.json().data.entry).toMatchObject({ email: "a@gmail.com", signedIn: false });
    const again = await add("a@gmail.com");
    expect(again.statusCode).toBe(200);
    expect(types("allowlist.added")).toHaveLength(1);
    expect(parseEvent(types("allowlist.added")[0]).success).toBe(true);
    const audit = (await app.inject({ method: "GET", url: "/admin/audit", headers: ADMIN })).json();
    expect(audit.data.entries.map((e: { action: string }) => e.action)).toEqual([
      "allowlist.added",
    ]);
  });

  it("rejects an invalid address", async () => {
    const { add, types } = setup();
    expect((await add("not-an-email")).statusCode).toBe(400);
    expect(types("allowlist.added")).toHaveLength(0);
  });

  it("refuses another entry once identity.max_users entries exist", async () => {
    const { add, app, types } = setup({ settings: { "identity.max_users": 2 } });
    expect((await add("a@gmail.com")).statusCode).toBe(201);
    expect((await add("b@gmail.com")).statusCode).toBe(201);
    const res = await add("c@gmail.com");
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("identity.user_limit_reached");
    expect(types("allowlist.added")).toHaveLength(2);
    const list = await app.inject({ method: "GET", url: "/admin/allowlist", headers: ADMIN });
    expect(list.json().data.entries).toHaveLength(2);
    // Re-adding a listed address is not a new entry.
    expect((await add("a@gmail.com")).statusCode).toBe(200);
  });

  it("lists entries with whether each has signed in", async () => {
    const { add, signIn, app } = setup();
    await add("a@gmail.com");
    await add("b@gmail.com");
    await signIn("a@gmail.com");
    const list = await app.inject({ method: "GET", url: "/admin/allowlist", headers: ADMIN });
    const byEmail = Object.fromEntries(
      list.json().data.entries.map((e: { email: string }) => [e.email, e]),
    );
    expect(byEmail["a@gmail.com"]).toMatchObject({ signedIn: true, state: "onboarding" });
    expect(byEmail["b@gmail.com"]).toMatchObject({ signedIn: false, state: null });
  });

  it("removing an address suspends its account, ends sessions and emits events", async () => {
    const { add, remove, signIn, app, store, types } = setup();
    await add("a@gmail.com");
    const res = await signIn("a@gmail.com");
    const gone = await remove("a@gmail.com");
    expect(gone.statusCode).toBe(200);
    expect((await store.findUserByEmail("a@gmail.com"))!.state).toBe("suspended");
    const verify = await app.inject({
      method: "POST",
      url: "/sessions/verify",
      payload: { token: res.json().data.sessionToken },
    });
    expect(verify.statusCode).toBe(401);
    expect(types("user.suspended")).toHaveLength(1);
    expect(types("allowlist.removed")).toHaveLength(1);
    expect((await signIn("a@gmail.com")).json().error.code).toBe("identity.not_allowed");
    expect((await remove("a@gmail.com")).statusCode).toBe(404);
  });

  it("removing an address that never signed in just drops the entry", async () => {
    const { add, remove, signIn, store } = setup();
    await add("a@gmail.com");
    expect((await remove("a@gmail.com")).statusCode).toBe(200);
    expect((await signIn("a@gmail.com")).statusCode).toBe(403);
    expect(await store.countUsers()).toBe(0);
  });

  it("adding a removed address again restores an unfinished account to onboarding", async () => {
    const { add, remove, signIn, store } = setup();
    await add("a@gmail.com");
    await signIn("a@gmail.com");
    await remove("a@gmail.com");
    await add("a@gmail.com");
    expect((await store.findUserByEmail("a@gmail.com"))!.state).toBe("onboarding");
    expect((await signIn("a@gmail.com")).statusCode).toBe(200);
  });

  it("restores a finished account to active", async () => {
    const { add, remove, signIn, store } = setup();
    await add("a@gmail.com");
    await signIn("a@gmail.com");
    const user = (await store.findUserByEmail("a@gmail.com"))!;
    await store.saveUser({ ...user, state: "active", activatedEventAt: NOW.toISOString() });
    await remove("a@gmail.com");
    await add("a@gmail.com");
    expect((await store.findUserByEmail("a@gmail.com"))!.state).toBe("active");
  });

  it("never removes the first admin", async () => {
    const { app, remove, signIn } = setup({ bootstrapAdminEmail: "root@x.com" });
    await signIn("root@x.com");
    const res = await remove("root@x.com");
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("identity.first_admin_protected");
    expect(
      (await app.inject({ method: "GET", url: "/admin/allowlist", headers: ADMIN })).json().data
        .entries,
    ).toHaveLength(1);
  });
});

describe("superseded sign-in routes", () => {
  it.each([
    ["POST", "/invitations"],
    ["POST", "/invitations/accept"],
    ["GET", "/admin/invitations"],
    ["POST", "/auth/magic-link"],
    ["POST", "/auth/magic-link/verify"],
  ])("%s %s no longer exists", async (method, url) => {
    const res = await setup().app.inject({
      method: method as "GET",
      url,
      headers: ADMIN,
      payload: method === "GET" ? undefined : {},
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("failures and races", () => {
  it("keeps the sign-in and re-sends user.allowed on a later sign-in", async () => {
    const sent: EventEnvelope[] = [];
    const state = { failing: false };
    const { add, signIn } = setup({
      publish: (e) => {
        if (state.failing) throw new Error("nats down");
        sent.push(e);
      },
    });
    await add("a@gmail.com");
    state.failing = true;
    expect((await signIn("a@gmail.com")).statusCode).toBe(200);
    expect(sent.filter((e) => e.type === "user.allowed")).toHaveLength(0);
    state.failing = false;
    await signIn("a@gmail.com");
    await signIn("a@gmail.com");
    expect(sent.filter((e) => e.type === "user.allowed")).toHaveLength(1);
  });

  it("returns the winner's account when two first sign-ins race", async () => {
    const { add, signIn, store } = setup();
    await add("a@gmail.com");
    const real = store.insertUser.bind(store);
    store.insertUser = async (u) => {
      await real({ ...u, id: "winner" });
      return false;
    };
    const res = await signIn("a@gmail.com");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.user.id).toBe("winner");
  });
});

describe("fresh admin session", () => {
  const verify = (app: ReturnType<typeof setup>["app"], token: string) =>
    app.inject({ method: "POST", url: "/sessions/verify", payload: { token } });

  it("marks a session fresh within admin.fresh_session_minutes and stale after", async () => {
    let at = NOW;
    const { signIn, app } = setup({
      bootstrapAdminEmail: "root@x.com",
      now: () => at,
      settings: { "admin.fresh_session_minutes": 30 },
    });
    const token = (await signIn("root@x.com")).json().data.sessionToken;
    at = new Date(NOW.getTime() + 30 * 60_000);
    expect((await verify(app, token)).json().data.fresh).toBe(true);
    at = new Date(NOW.getTime() + 30 * 60_000 + 1000);
    const stale = await verify(app, token);
    expect(stale.statusCode).toBe(200);
    expect(stale.json().data.fresh).toBe(false);
  });

  it("makes a new sign-in fresh again", async () => {
    let at = NOW;
    const { signIn, app } = setup({ bootstrapAdminEmail: "root@x.com", now: () => at });
    await signIn("root@x.com");
    at = new Date(NOW.getTime() + 3 * 3600_000);
    const token = (await signIn("root@x.com")).json().data.sessionToken;
    expect((await verify(app, token)).json().data.fresh).toBe(true);
  });
});

describe("admin allowlist audit and privacy", () => {
  it("audits removal and returns only address, time, sign-in flag and state", async () => {
    const { add, remove, signIn, app } = setup();
    await add("a@gmail.com");
    await signIn("a@gmail.com");
    await remove("a@gmail.com");
    await add("a@gmail.com");
    const audit = (await app.inject({ method: "GET", url: "/admin/audit", headers: ADMIN })).json();
    expect(audit.data.entries.map((e: { action: string }) => e.action)).toEqual([
      "allowlist.added",
      "allowlist.removed",
      "allowlist.added",
    ]);
    const list = (
      await app.inject({ method: "GET", url: "/admin/allowlist", headers: ADMIN })
    ).json();
    expect(Object.keys(list.data.entries[0]).sort()).toEqual([
      "addedAt",
      "email",
      "signedIn",
      "state",
    ]);
  });
});

describe("retrying a follow-up that failed after the audited change", () => {
  const EMAIL = "a@gmail.com";

  /** A signed-in account, plus a switch that makes one store call fail. */
  async function signedIn() {
    const t = setup();
    await t.add(EMAIL);
    const token: string = (await t.signIn(EMAIL)).json().data.sessionToken;
    const breakOnce = (method: "saveUser" | "revokeSession" | "listSessions") => {
      const real = t.store[method];
      t.store[method] = async () => {
        t.store[method] = real as never;
        throw new Error("database unavailable");
      };
    };
    const account = async () => (await t.store.findUserByEmail(EMAIL))!;
    const liveSessions = async () =>
      (await t.store.listSessions((await account()).id)).filter((s) => !s.revokedAt);
    const actions = async () => {
      const res = await t.app.inject({ method: "GET", url: "/admin/audit", headers: ADMIN });
      return res.json().data.entries.map((e: { action: string }) => e.action);
    };
    const verify = () =>
      t.app.inject({ method: "POST", url: "/sessions/verify", payload: { token } });
    t.events.length = 0;
    return { ...t, breakOnce, account, liveSessions, actions, verify };
  }

  it.each(["saveUser", "listSessions", "revokeSession"] as const)(
    "a retried removal suspends and signs out after %s failed",
    async (method) => {
      const t = await signedIn();
      t.breakOnce(method);
      expect((await t.remove(EMAIL)).statusCode).toBe(500);
      const retry = await t.remove(EMAIL);
      expect(retry.statusCode).toBe(200);
      expect(retry.json().data.entry).toEqual({ email: EMAIL });
      expect((await t.account()).state).toBe("suspended");
      expect(await t.liveSessions()).toEqual([]);
      expect((await t.verify()).statusCode).toBe(401);
      expect(t.types("user.suspended")).toHaveLength(1);
      expect(t.types("allowlist.removed")).toHaveLength(1);
      expect(await t.actions()).toEqual(["allowlist.removed", "allowlist.added"]);
      // Nothing is left to finish, so a further attempt finds no entry.
      expect((await t.remove(EMAIL)).statusCode).toBe(404);
      expect(t.types("user.suspended")).toHaveLength(1);
    },
  );

  it("adding the address again reactivates after the reactivation failed", async () => {
    const t = await signedIn();
    await t.remove(EMAIL);
    t.events.length = 0;
    t.breakOnce("saveUser");
    expect((await t.add(EMAIL)).statusCode).toBe(500);
    const retry = await t.add(EMAIL);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().data.entry).toMatchObject({ email: EMAIL, state: "onboarding" });
    expect((await t.signIn(EMAIL)).statusCode).toBe(200);
    expect(t.types("allowlist.added")).toHaveLength(1);
    expect(await t.actions()).toEqual(["allowlist.added", "allowlist.removed", "allowlist.added"]);
    await t.add(EMAIL);
    expect(t.types("allowlist.added")).toHaveLength(1);
  });

  it("restores a finished account to active on the retried add", async () => {
    const t = await signedIn();
    await t.store.saveUser({
      ...(await t.account()),
      state: "active",
      activatedEventAt: NOW.toISOString(),
    });
    await t.remove(EMAIL);
    t.breakOnce("saveUser");
    await t.add(EMAIL);
    await t.add(EMAIL);
    expect((await t.account()).state).toBe("active");
  });

  it.each(["saveUser", "listSessions", "revokeSession"] as const)(
    "rejects the old sessions when added again after a removal failed at %s",
    async (method) => {
      const t = await signedIn();
      t.breakOnce(method);
      expect((await t.remove(EMAIL)).statusCode).toBe(500);
      expect((await t.add(EMAIL)).statusCode).toBe(201);
      expect((await t.verify()).statusCode).toBe(401);
      expect(await t.liveSessions()).toEqual([]);
      // The account itself is usable again, through a new sign-in.
      const token = (await t.signIn(EMAIL)).json().data.sessionToken;
      const fresh = await t.app.inject({
        method: "POST",
        url: "/sessions/verify",
        payload: { token },
      });
      expect(fresh.statusCode).toBe(200);
    },
  );

  it("does not list the address again while its old sessions cannot be ended", async () => {
    const t = await signedIn();
    t.breakOnce("revokeSession");
    await t.remove(EMAIL);
    t.breakOnce("revokeSession");
    expect((await t.add(EMAIL)).statusCode).toBe(500);
    expect(await t.store.findAllowlistEntry(EMAIL)).toBeUndefined();
    expect((await t.verify()).statusCode).toBe(401);
    expect((await t.add(EMAIL)).statusCode).toBe(201);
    expect((await t.verify()).statusCode).toBe(401);
  });

  it("ends a session still live on a listed, suspended account before restoring it", async () => {
    const t = await signedIn();
    await t.store.saveUser({ ...(await t.account()), state: "suspended" });
    t.breakOnce("revokeSession");
    expect((await t.add(EMAIL)).statusCode).toBe(500);
    expect((await t.account()).state).toBe("suspended");
    expect((await t.add(EMAIL)).statusCode).toBe(200);
    expect((await t.verify()).statusCode).toBe(401);
    expect((await t.account()).state).toBe("onboarding");
  });

  it("keeps the sessions when a listed account is added once more", async () => {
    const t = await signedIn();
    expect((await t.add(EMAIL)).statusCode).toBe(200);
    expect((await t.verify()).statusCode).toBe(200);
  });
});

describe("sessions of an address that is no longer on the allowlist", () => {
  type App = ReturnType<typeof setup>["app"];
  const verify = (app: App, token: string) =>
    app.inject({ method: "POST", url: "/sessions/verify", payload: { token } });

  it.each(["saveUser", "listSessions", "revokeSession"] as const)(
    "rejects the old session without a retry after a removal failed at %s",
    async (method) => {
      const { add, remove, signIn, app, store } = setup();
      await add("a@gmail.com");
      const token = (await signIn("a@gmail.com")).json().data.sessionToken;
      store[method] = async () => {
        throw new Error("database unavailable");
      };
      expect((await remove("a@gmail.com")).statusCode).toBe(500);
      expect(await store.findAllowlistEntry("a@gmail.com")).toBeUndefined();
      const res = await verify(app, token);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("identity.invalid_session");
    },
  );

  it.each(["onboarding", "active"] as const)(
    "rejects an %s account that has no entry, whatever its role",
    async (state) => {
      const { add, signIn, app, store } = setup({ bootstrapAdminEmail: "root@x.com" });
      await add("a@gmail.com");
      const token = (await signIn("a@gmail.com")).json().data.sessionToken;
      const user = (await store.findUserByEmail("a@gmail.com"))!;
      await store.saveUser({ ...user, state, role: "admin" });
      await store.deleteAllowlistEntry("a@gmail.com");
      expect((await verify(app, token)).statusCode).toBe(401);
    },
  );

  it("accepts the bootstrap admin, with or without an entry", async () => {
    const { signIn, app, store } = setup({ bootstrapAdminEmail: "Root@x.com" });
    const token = (await signIn("root@x.com")).json().data.sessionToken;
    expect((await verify(app, token)).statusCode).toBe(200);
    await store.deleteAllowlistEntry("root@x.com");
    const res = await verify(app, token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.user.role).toBe("admin");
  });

  it("keeps a former bootstrap admin signed in through the entry made for them", async () => {
    const first = setup({ bootstrapAdminEmail: "root@x.com" });
    const token = (await first.signIn("root@x.com")).json().data.sessionToken;
    const changed = setup({ store: first.store, bootstrapAdminEmail: "other@x.com" });
    expect((await verify(changed.app, token)).statusCode).toBe(200);
  });

  it("compares a stored address with the allowlist whatever its case", async () => {
    const { add, signIn, app, store } = setup();
    await add("a@gmail.com");
    const token = (await signIn("a@gmail.com")).json().data.sessionToken;
    const user = (await store.findUserByEmail("a@gmail.com"))!;
    await store.saveUser({ ...user, email: "A@Gmail.com" });
    expect((await verify(app, token)).statusCode).toBe(200);
  });
});

describe("accounts left half suspended by a failed removal", () => {
  const EMAIL = "a@gmail.com";
  type Method = "saveUser" | "revokeSession" | "listSessions";

  const listUsers = async (app: ReturnType<typeof setup>["app"]) => {
    const res = await app.inject({
      method: "GET",
      url: "/internal/users",
      headers: { "x-internal-service": "monitor" },
    });
    expect(res.statusCode).toBe(200);
    return res.json().data.userIds as string[];
  };

  /** An active account whose removal fails at `method`; `heal` makes the store work again. */
  async function failedRemoval(method: Method, extra: Partial<IdentityDeps> = {}) {
    const t = setup(extra);
    await t.add(EMAIL);
    await t.signIn(EMAIL);
    const user = (await t.store.findUserByEmail(EMAIL))!;
    await t.store.saveUser({ ...user, state: "active", activatedEventAt: NOW.toISOString() });
    t.events.length = 0;
    const real = t.store[method];
    t.store[method] = async () => {
      throw new Error("database unavailable");
    };
    expect((await t.remove(EMAIL)).statusCode).toBe(500);
    const heal = () => {
      t.store[method] = real as never;
    };
    const account = async () => (await t.store.findUserByEmail(EMAIL))!;
    const liveSessions = async () =>
      (await t.store.listSessions(user.id)).filter((s) => !s.revokedAt);
    return { ...t, id: user.id, heal, account, liveSessions };
  }

  it.each(["saveUser", "listSessions", "revokeSession"] as const)(
    "does not list the user for background jobs after %s failed",
    async (method) => {
      const t = await failedRemoval(method);
      expect(await listUsers(t.app)).not.toContain(t.id);
    },
  );

  it.each(["saveUser", "listSessions", "revokeSession"] as const)(
    "finishes the suspension and publishes user.suspended once after %s failed",
    async (method) => {
      const t = await failedRemoval(method);
      t.heal();
      await listUsers(t.app);
      await listUsers(t.app);
      expect((await t.account()).state).toBe("suspended");
      expect(await t.liveSessions()).toEqual([]);
      expect(t.types("user.suspended").map((e) => e.userId)).toEqual([t.id]);
      expect(parseEvent(t.types("user.suspended")[0]).success).toBe(true);
    },
  );

  it("still answers while the suspension cannot be finished, and finishes it later", async () => {
    const t = await failedRemoval("saveUser");
    expect(await listUsers(t.app)).toEqual([]);
    expect(t.types("user.suspended")).toHaveLength(0);
    t.heal();
    await listUsers(t.app);
    expect(t.types("user.suspended")).toHaveLength(1);
  });

  it("publishes once when two jobs list users at the same time", async () => {
    const t = await failedRemoval("saveUser");
    t.heal();
    await Promise.all([listUsers(t.app), listUsers(t.app)]);
    expect(t.types("user.suspended")).toHaveLength(1);
  });

  it("finishes an onboarding account as well", async () => {
    const t = setup();
    await t.add(EMAIL);
    await t.signIn(EMAIL);
    await t.store.deleteAllowlistEntry(EMAIL);
    expect(await listUsers(t.app)).toEqual([]);
    expect((await t.store.findUserByEmail(EMAIL))!.state).toBe("suspended");
    expect(t.types("user.suspended")).toHaveLength(1);
  });

  it("leaves the bootstrap admin and closing accounts alone", async () => {
    const t = setup({ bootstrapAdminEmail: "Root@x.com" });
    await t.signIn("root@x.com");
    await t.add(EMAIL);
    await t.signIn(EMAIL);
    const admin = (await t.store.findUserByEmail("root@x.com"))!;
    await t.store.saveUser({ ...admin, state: "active" });
    const other = (await t.store.findUserByEmail(EMAIL))!;
    await t.store.saveUser({ ...other, state: "closing" });
    await t.store.deleteAllowlistEntry("root@x.com");
    await t.store.deleteAllowlistEntry(EMAIL);
    expect(await listUsers(t.app)).toEqual([admin.id]);
    expect((await t.store.findUserByEmail(EMAIL))!.state).toBe("closing");
    expect(t.types("user.suspended")).toHaveLength(0);
  });
});
