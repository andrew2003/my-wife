import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import {
  createApp,
  createCalendarConnection,
  createChosenProviders,
  createDrizzleAppleCredentialStore,
  createDrizzleCalendarStateStore,
  createDrizzleChosenProviders,
  createDrizzleEventMap,
  createDrizzleLinkStore,
  migrate,
  type GoogleOAuthClient,
} from "../src/index";

const url = process.env.DATABASE_URL;
const KEY = "k".repeat(32);
const CREDS = { appleId: "who@example.test", appPassword: "abcd-efgh-ijkl-mnop" } as never;

const google: GoogleOAuthClient = {
  buildAuthorizationUrl: () => "https://accounts.example.test/auth",
  exchangeCode: async () => ({ refreshToken: "refresh-secret", accessToken: "a" }),
  testWrite: async () => {},
  refreshAccessToken: async () => ({ accessToken: "a" }),
  revoke: async () => {},
};

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("durable calendar connections (PostgreSQL)", () => {
  /** One service process: a fresh pool and stores over the same database. */
  function start() {
    const handle = createDb(url!);
    const links = createDrizzleLinkStore(handle.db);
    const apple = createDrizzleAppleCredentialStore(handle.db, KEY);
    const chosen = createDrizzleChosenProviders(handle.db);
    const app = createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "silent" }), {
      chosenProviders: chosen,
      syncAuth: { google, store: links, hasConsent: async () => true },
      appleSetup: {
        fetch: async () => new Response(null, { status: 500 }),
        credentials: apple,
        hasConsent: async () => true,
      },
    });
    const revoke = (userId: string, kind?: string) =>
      app.inject({ method: "POST", url: "/events/consent-revoked", payload: { userId, kind } });
    const stop = async () => void (await app.close(), await handle.close());
    return { handle, links, apple, chosen, revoke, stop };
  }
  const connect = async (s: ReturnType<typeof start>, userId: string) => {
    await s.links.put({
      userId,
      target: "calendar",
      state: "ready",
      pendingState: null,
      refreshTokenEnc: "v1.sealed.token.data",
      lastSyncedAt: "2026-12-17T03:00:00.000Z",
      maskTitles: true,
      calendarId: "cal-1",
    });
    await s.apple.save(userId, CREDS);
    await s.chosen.add(userId, "google");
    await s.chosen.add(userId, "apple");
  };

  beforeAll(async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    await handle.db.execute(
      sql.raw(
        "DELETE FROM sync.link; DELETE FROM sync.apple_credential; DELETE FROM sync.chosen_provider",
      ),
    );
    await handle.close();
  });
  afterAll(async () => {
    const handle = createDb(url!);
    await handle.db.execute(
      sql.raw(
        "DELETE FROM sync.link; DELETE FROM sync.apple_credential; DELETE FROM sync.chosen_provider",
      ),
    );
    await handle.close();
  });

  it("is still connected after a restart, and the credentials are sealed", async () => {
    const first = start();
    await connect(first, "u1");
    await first.stop();

    const second = start();
    const connected = createCalendarConnection({ links: second.links, apple: second.apple });
    expect(await connected("u1", "google")).toBe(true);
    expect(await connected("u1", "apple")).toBe(true);
    expect(await connected("u2", "google")).toBe(false);
    expect(await second.links.get("u1", "calendar")).toMatchObject({
      calendarId: "cal-1",
      maskTitles: true,
      lastSyncedAt: "2026-12-17T03:00:00.000Z",
    });
    const choice = createChosenProviders({ store: second.chosen, setting: async () => [] });
    expect((await choice("u1")).sort()).toEqual(["apple", "google"]);
    const dump = JSON.stringify(
      (await second.handle.db.execute(sql.raw("SELECT * FROM sync.apple_credential"))).rows,
    );
    expect(dump).not.toContain("abcd-efgh");
    expect(dump).not.toContain("who@example.test");
    await second.stop();
  });

  it("drops only the Apple link and credentials when the Apple consent is revoked", async () => {
    const s = start();
    await connect(s, "u3");
    await connect(s, "u4");
    expect((await s.revoke("u3", "apple_calendar_sync")).statusCode).toBe(200);
    expect(await s.apple.load("u3")).toBeNull();
    expect(await s.chosen.list("u3")).toEqual(["google"]);
    expect((await s.links.get("u3", "calendar"))?.refreshTokenEnc).toBe("v1.sealed.token.data");
    expect(await s.apple.load("u4")).toEqual(CREDS);
    expect((await s.chosen.list("u4")).sort()).toEqual(["apple", "google"]);
    await s.stop();
  });

  it("drops only the Google link and tokens when the Google consent is revoked", async () => {
    const s = start();
    await connect(s, "u5");
    await s.revoke("u5", "google_sync");
    expect(await s.links.get("u5", "calendar")).toMatchObject({
      state: "revoked",
      refreshTokenEnc: null,
    });
    expect(await s.chosen.list("u5")).toEqual(["apple"]);
    expect(await s.apple.load("u5")).toEqual(CREDS);
    await s.stop();
  });

  it("ignores a revoked consent of another kind", async () => {
    const s = start();
    await connect(s, "u6");
    await s.revoke("u6", "email");
    expect((await s.links.get("u6", "calendar"))?.state).toBe("ready");
    expect(await s.apple.load("u6")).toEqual(CREDS);
    expect((await s.chosen.list("u6")).sort()).toEqual(["apple", "google"]);
    await s.stop();
  });

  it("keeps a disconnected calendar out of the choice until it is connected again", async () => {
    const userId = `disconnect-${Date.now()}`;
    const first = start();
    await migrate(first.handle.db);
    await first.chosen.add(userId, "google");
    await first.chosen.disconnect(userId, "google");
    await first.stop();

    const second = start();
    const chosen = createChosenProviders({ store: second.chosen, setting: async () => ["google"] });
    expect(await chosen(userId)).toEqual([]);
    expect(await second.chosen.disconnected("someone-else")).toEqual([]);
    await second.chosen.add(userId, "google");
    expect(await chosen(userId)).toEqual(["google"]);
    await second.stop();
  });
});

describe.skipIf(!url)("durable calendar events and results (PostgreSQL)", () => {
  const open = () => {
    const handle = createDb(url!);
    return {
      handle,
      google: createDrizzleEventMap(handle.db, "google"),
      apple: createDrizzleEventMap(handle.db, "apple"),
      state: createDrizzleCalendarStateStore(handle.db),
    };
  };
  const clear = async () => {
    const handle = createDb(url!);
    await migrate(handle.db);
    await handle.db.execute(sql.raw("DELETE FROM sync.event_map; DELETE FROM sync.calendar_state"));
    await handle.close();
  };
  beforeAll(clear);
  afterAll(clear);

  it("keeps one event map per provider and user across a restart", async () => {
    const first = open();
    const entry = { entityId: "task-1", externalId: "ab", fingerprint: "f1" };
    await first.google.put("u1", entry);
    await first.google.put("u1", { ...entry, fingerprint: "f2" });
    await first.apple.put("u1", entry);
    await first.apple.delete("u1", "task-1");
    await first.handle.close();

    const second = open();
    expect(await second.google.get("u1", "task-1")).toEqual({ ...entry, fingerprint: "f2" });
    expect(await second.google.list("u1")).toHaveLength(1);
    expect(await second.google.list("u2")).toEqual([]);
    expect(await second.apple.list("u1")).toEqual([]);
    await second.handle.close();
  });

  it("keeps the sync results of each user across a restart", async () => {
    const first = open();
    const state = { lastRunAt: "2026-12-22T00:00:00.000Z", results: {} };
    await first.state.save("u1", state);
    await first.state.save("u1", { ...state, fingerprint: "x" });
    await first.handle.close();

    const second = open();
    expect(await second.state.load("u1")).toEqual({ ...state, fingerprint: "x" });
    expect(await second.state.load("u2")).toBeUndefined();
    await second.handle.close();
  });
});
