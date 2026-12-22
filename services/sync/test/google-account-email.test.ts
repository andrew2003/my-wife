/** The linked Google account email (MW-580, #1389). */
import { PassThrough } from "node:stream";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CalendarStatusResponseSchema } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import {
  createApp,
  createCalendarAccountLabel,
  createDemoCalendar,
  createDrizzleLinkStore,
  createGoogleCalendarOAuthClient,
  decryptToken,
  GoogleAuthService,
  InMemoryLinkStore,
  migrate,
  seedDemoCalendar,
} from "../src/index";

const KEY = "k".repeat(32);
const NOW = new Date("2026-12-22T03:00:00Z");
const EMAIL = "linked.person@example.test";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";

/** Fake Google: token endpoint, userinfo and the calendar API. */
function fakeGoogle(opts: { userinfo?: () => Response } = {}) {
  const calls: string[] = [];
  const fetchFn = async (url: string, init: { headers?: unknown }) => {
    calls.push(url);
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ refresh_token: "refresh-secret", access_token: "access-secret" });
    }
    if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer access-secret");
      return opts.userinfo?.() ?? Response.json({ email: EMAIL });
    }
    if (url === "https://www.googleapis.com/calendar/v3/calendars") {
      return Response.json({ id: "cal-1" });
    }
    return Response.json({});
  };
  return { fetchFn, calls };
}

function setup(google = fakeGoogle()) {
  const links = new InMemoryLinkStore();
  const logs: string[] = [];
  const logStream = new PassThrough();
  logStream.on("data", (c) => logs.push(String(c)));
  const client = createGoogleCalendarOAuthClient({
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://wife.example.test/api/sync/link/google/callback",
    fetch: google.fetchFn,
    now: () => NOW,
    calendarName: "My Wife",
    testEventTitle: "Test event",
  });
  const coordinator = createDemoCalendar({
    links,
    encryptionKey: KEY,
    providers: {},
    chosen: [],
  });
  const app = createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "debug" }), {
    logStream,
    calendar: { coordinator, now: () => NOW },
    syncAuth: { google: client, store: links, hasConsent: async () => true, now: () => NOW },
  });
  const headers = { "x-user-id": "u1" };
  const start = async (target: "calendar" | "sheets" = "calendar") => {
    const res = await app.inject({
      method: "POST",
      url: "/sync/link/start",
      headers,
      payload: { target },
    });
    return new URL(res.json().data.authorizationUrl);
  };
  const connect = async () => {
    const state = (await start()).searchParams.get("state");
    await app.inject({
      method: "GET",
      url: `/sync/link/google/callback?code=c&state=${state}`,
      headers,
    });
  };
  const label = async () => {
    const res = await app.inject({ method: "GET", url: "/sync/calendar/status", headers });
    const body = CalendarStatusResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("status failed");
    return body.data.google;
  };
  const stored = async () => (await links.get("u1", "calendar"))!;
  const auth = new GoogleAuthService({
    google: client,
    store: links,
    encryptionKey: KEY,
    hasConsent: async () => true,
  });
  return { app, links, logs, google, start, connect, label, stored, auth };
}

describe("Google account email", () => {
  it("asks for the email scope beside the calendar scope", async () => {
    const t = setup();
    const scopes = (await t.start()).searchParams.get("scope")!.split(" ");
    expect(scopes.sort()).toEqual(["email", CALENDAR_SCOPE].sort());
  });

  it("does not ask for the email for the sheet link", async () => {
    const t = setup();
    const scope = (await t.start("sheets")).searchParams.get("scope")!;
    expect(scope.split(" ")).not.toContain("email");
  });

  it("stores the email sealed and returns it on the calendar connection route", async () => {
    const t = setup();
    await t.connect();
    expect(await t.label()).toMatchObject({ connected: true, accountLabel: EMAIL });
    const record = await t.stored();
    expect(JSON.stringify(record)).not.toContain(EMAIL);
    expect(decryptToken(record.accountEmailEnc!, KEY)).toBe(EMAIL);
    const status = await t.app.inject({
      method: "GET",
      url: "/sync/status",
      headers: { "x-user-id": "u1" },
    });
    expect(status.body).not.toContain(EMAIL);
    expect(status.body).not.toContain(record.accountEmailEnc!);
  });

  it.each([
    ["is refused", () => new Response("no", { status: 401 })],
    ["has no address", () => Response.json({})],
    ["is not JSON", () => new Response("<html>")],
  ])("still connects when the userinfo answer %s", async (_name, userinfo) => {
    const t = setup(fakeGoogle({ userinfo }));
    await t.connect();
    expect(await t.label()).toMatchObject({ connected: true, accountLabel: null });
  });

  it("removes the email on disconnect", async () => {
    const t = setup();
    await t.connect();
    const res = await t.app.inject({
      method: "DELETE",
      url: "/sync/calendar/connections/google",
      headers: { "x-user-id": "u1" },
    });
    expect(res.statusCode).toBe(200);
    expect((await t.stored()).accountEmailEnc).toBeNull();
    expect((await t.label()).accountLabel).toBeNull();
  });

  it("removes the email when the consent is revoked", async () => {
    const t = setup();
    await t.connect();
    await t.auth.revokeConsent("u1");
    expect((await t.stored()).accountEmailEnc).toBeNull();
  });

  it("removes the email when a new connection starts", async () => {
    const t = setup();
    await t.connect();
    await t.start();
    expect((await t.stored()).accountEmailEnc).toBeNull();
  });

  it("leaves it empty for an earlier connection, which keeps working", async () => {
    const t = setup();
    await t.connect();
    const { accountEmailEnc: _dropped, ...old } = await t.stored();
    await t.links.put(old);
    t.google.calls.length = 0;
    expect(await t.label()).toMatchObject({ connected: true, accountLabel: null });
    expect(await t.auth.accessToken("u1", "calendar")).toBe("access-secret");
    expect(t.google.calls).toEqual(["https://oauth2.googleapis.com/token"]);
  });

  it("never logs the email", async () => {
    const t = setup();
    await t.connect();
    await t.label();
    await t.auth.disconnect("u1", "calendar");
    expect(t.logs.length).toBeGreaterThan(0);
    expect(t.logs.join("")).not.toContain(EMAIL);
  });

  it("shows no label, not an error, when the stored value cannot be opened", async () => {
    const links = new InMemoryLinkStore();
    await links.put({
      userId: "u1",
      target: "calendar",
      state: "ready",
      pendingState: null,
      refreshTokenEnc: null,
      lastSyncedAt: null,
      maskTitles: false,
      accountEmailEnc: "v1.not.a.token",
    });
    const label = createCalendarAccountLabel({ links, encryptionKey: KEY });
    expect(await label("u1", "google")).toBeNull();
  });

  it("keeps the made-up account of the demo", async () => {
    const links = new InMemoryLinkStore();
    const coordinator = createDemoCalendar({
      links,
      encryptionKey: KEY,
      googleAccount: "demo@example.test",
    });
    await seedDemoCalendar({ links, coordinator, userId: "u1", now: NOW });
    const status = await coordinator.connectionStatus("u1");
    expect(status.google.accountLabel).toBe("demo@example.test");
  });
});

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("the email in PostgreSQL", () => {
  it("survives a restart and is removed again", async () => {
    const userId = `email-${Date.now()}`;
    const record = {
      userId,
      target: "calendar" as const,
      state: "ready" as const,
      pendingState: null,
      refreshTokenEnc: null,
      lastSyncedAt: null,
      maskTitles: false,
    };
    const first = createDb(url!);
    await migrate(first.db);
    await createDrizzleLinkStore(first.db).put({ ...record, accountEmailEnc: "v1.a.b.c" });
    await first.close();

    const second = createDb(url!);
    const links = createDrizzleLinkStore(second.db);
    expect((await links.get(userId, "calendar"))?.accountEmailEnc).toBe("v1.a.b.c");
    await links.put({ ...record, accountEmailEnc: null });
    expect((await links.get(userId, "calendar"))?.accountEmailEnc).toBeUndefined();
    await second.db.execute(sql`DELETE FROM sync.link WHERE user_id = ${userId}`);
    await second.close();
  });
});
