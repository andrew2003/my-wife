import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CalendarSetupReturnQuerySchema } from "@my-wife/contracts";
import {
  CalendarSyncService,
  createApp,
  createGoogleCalendarOAuthClient,
  InMemoryEventMap,
  InMemoryLinkStore,
  SETUP_TEST_EVENT_ID,
} from "../src/index";

const KEY = "k".repeat(32);
const NOW = new Date("2026-12-17T03:00:00Z");
const SECRETS = ["refresh-secret-123", "access-secret-456", "client-secret-789"];
const WEB = "https://wife.example.test";

type Call = { url: string; method: string; body: string };

/** Fake Google: token endpoint and the calendar API. */
function fakeGoogle(opts: { failEvent?: number; failToken?: boolean } = {}) {
  const calls: Call[] = [];
  const state = { ...opts, calendars: 0, events: new Set<string>() };
  const fetchFn = async (url: string, init: { method?: string; body?: unknown }) => {
    const method = init.method ?? "GET";
    const body = String(init.body ?? "");
    calls.push({ url, method, body });
    if (url === "https://oauth2.googleapis.com/token") {
      if (state.failToken) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({
        refresh_token: "refresh-secret-123",
        access_token: "access-secret-456",
      });
    }
    if (url === "https://www.googleapis.com/calendar/v3/calendars" && method === "POST") {
      state.calendars += 1;
      return Response.json({ id: `cal-${state.calendars}@group.calendar.google.com` });
    }
    if (url.includes("/events")) {
      if (state.failEvent) return new Response("no", { status: state.failEvent });
      if (method === "POST") {
        const id = (JSON.parse(body) as { id: string }).id;
        if (state.events.has(id)) return new Response("exists", { status: 409 });
        state.events.add(id);
      }
      return Response.json({});
    }
    return new Response("unexpected", { status: 500 });
  };
  return { fetchFn, calls, state };
}

async function setup(
  google = fakeGoogle(),
  opts: { consent?: boolean; webUrl?: string | undefined } = {},
) {
  const store = new InMemoryLinkStore();
  const logs: string[] = [];
  const logStream = new PassThrough();
  logStream.on("data", (c) => logs.push(String(c)));
  const app = await createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "debug" }), {
    logStream,
    syncAuth: {
      store,
      webUrl: "webUrl" in opts ? opts.webUrl : `${WEB}/`,
      google: createGoogleCalendarOAuthClient({
        clientId: "client-id",
        clientSecret: "client-secret-789",
        redirectUri: `${WEB}/api/sync/link/google/callback`,
        fetch: google.fetchFn,
        now: () => NOW,
        calendarName: "My Wife",
        testEventTitle: "Test event",
      }),
      hasConsent: async () => opts.consent ?? true,
      now: () => NOW,
    },
  });
  const bodies: string[] = [];
  const start = async () => {
    const res = await app.inject({
      method: "POST",
      url: "/sync/link/start",
      headers: { "x-user-id": "u1" },
      payload: { target: "calendar" },
    });
    bodies.push(res.body);
    return new URL(res.json().data.authorizationUrl);
  };
  const back = async (query: string, user = "u1") => {
    const res = await app.inject({
      method: "GET",
      url: `/sync/link/google/callback?${query}`,
      headers: { "x-user-id": user },
    });
    bodies.push(res.body, String(res.headers.location));
    return res;
  };
  const link = async () => (await store.get("u1", "calendar"))!;
  return { app, store, start, back, link, logs, bodies, google };
}

const resultOf = (location: unknown) => {
  const url = new URL(String(location), "http://relative.invalid");
  return { url, query: CalendarSetupReturnQuerySchema.parse(Object.fromEntries(url.searchParams)) };
};

describe("Google Calendar from first-time setup", () => {
  it("asks for offline access to app-created calendars and the account email only", async () => {
    const { start } = await setup();
    const url = await start();
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/calendar.app.created email",
    );
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("redirect_uri")).toBe(`${WEB}/api/sync/link/google/callback`);
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.toString()).not.toContain("client-secret-789");
  });

  it("writes a test event to the My Wife calendar and returns to step 3 (criterion 1)", async () => {
    const t = await setup();
    const state = (await t.start()).searchParams.get("state");
    const res = await t.back(`code=auth-code&state=${state}`);
    expect(res.statusCode).toBe(302);
    const { url, query } = resultOf(res.headers.location);
    expect(url.origin).toBe(WEB);
    expect(url.pathname).toBe("/onboarding");
    expect(query).toEqual({ step: "3", calendar: "google", result: "connected" });

    const created = t.google.calls.find((c) => c.url.endsWith("/calendar/v3/calendars"))!;
    expect(JSON.parse(created.body)).toEqual({ summary: "My Wife" });
    const event = t.google.calls.find((c) => c.url.includes("/events"))!;
    expect(event.url).toContain(encodeURIComponent("cal-1@group.calendar.google.com"));
    expect(JSON.parse(event.body)).toMatchObject({
      id: SETUP_TEST_EVENT_ID,
      summary: "Test event",
      start: { dateTime: NOW.toISOString() },
    });
    expect(await t.link()).toMatchObject({
      state: "ready",
      calendarId: "cal-1@group.calendar.google.com",
    });
  });

  it("reuses the calendar and the test event on a second connect", async () => {
    const t = await setup();
    for (let i = 0; i < 2; i++) {
      const state = (await t.start()).searchParams.get("state");
      const res = await t.back(`code=c&state=${state}`);
      expect(resultOf(res.headers.location).query.result).toBe("connected");
    }
    expect(t.google.state.calendars).toBe(1);
  });

  it("says when the test event cannot be written, then succeeds on retry (criterion 4)", async () => {
    const t = await setup(fakeGoogle({ failEvent: 500 }));
    const state = (await t.start()).searchParams.get("state");
    const res = await t.back(`code=c&state=${state}`);
    expect(resultOf(res.headers.location).query).toMatchObject({
      result: "failed",
      reason: "test_event_failed",
    });
    expect(await t.link()).toMatchObject({ state: "error", refreshTokenEnc: null });

    t.google.state.failEvent = undefined;
    const again = (await t.start()).searchParams.get("state");
    const ok = await t.back(`code=c2&state=${again}`);
    expect(resultOf(ok.headers.location).query.result).toBe("connected");
    // The calendar made by the failed attempt is reused, not duplicated.
    expect(t.google.state.calendars).toBe(1);
  });

  it.each([
    ["a refused consent screen", "error=access_denied", "access_denied"],
    ["a failed code exchange", "code=c", "link_failed"],
  ])("reports %s", async (_name, params, reason) => {
    const t = await setup(fakeGoogle({ failToken: true }));
    const state = (await t.start()).searchParams.get("state");
    const res = await t.back(`${params}&state=${state}`);
    expect(resultOf(res.headers.location).query).toMatchObject({ result: "failed", reason });
    expect((await t.link()).state).toBe("error");
  });

  it("refuses a state that is not the user's and makes no Google call", async () => {
    const t = await setup();
    const state = (await t.start()).searchParams.get("state");
    const other = await t.back(`code=c&state=${state}`, "u2");
    expect(resultOf(other.headers.location).query.reason).toBe("invalid_state");
    const forged = await t.back("error=access_denied&state=forged");
    expect(resultOf(forged.headers.location).query.reason).toBe("invalid_state");
    expect((await t.link()).state).toBe("linking");
    expect(t.google.calls).toEqual([]);
  });

  it("never redirects anywhere but the configured web app", async () => {
    const t = await setup();
    const res = await t.back(
      "code=c&state=x&redirect=https://evil.test&returnTo=//evil.test&next=https://evil.test",
    );
    const { url } = resultOf(res.headers.location);
    expect(url.origin).toBe(WEB);
    expect(String(res.headers.location)).not.toContain("evil");
  });

  it("redirects to a relative path when no web address is configured", async () => {
    const t = await setup(fakeGoogle(), { webUrl: undefined });
    const res = await t.back("code=c&state=x");
    expect(String(res.headers.location).startsWith("/onboarding?")).toBe(true);
  });

  it("keeps tokens encrypted and out of responses and logs (criterion 5)", async () => {
    const t = await setup();
    const state = (await t.start()).searchParams.get("state");
    await t.back(`code=auth-code-secret&state=${state}`);
    const raw = JSON.stringify(t.store.dump());
    const seen = t.bodies.join("\n") + t.logs.join("\n");
    for (const secret of SECRETS) {
      expect(raw).not.toContain(secret);
      expect(seen).not.toContain(secret);
    }
    expect(t.logs.join("")).not.toContain("auth-code-secret");
  });
});

describe("the setup test event and reconciliation", () => {
  it("is not reported as a difference", async () => {
    const service = new CalendarSyncService({
      client: {
        createEvent: async () => {},
        updateEvent: async () => {},
        deleteEvent: async () => {},
        listEvents: async () => [
          {
            id: SETUP_TEST_EVENT_ID,
            title: "Test event",
            startsAt: NOW.toISOString(),
            endsAt: NOW.toISOString(),
          },
        ],
      },
      map: new InMemoryEventMap(),
      accessToken: async () => "t",
      maskTitles: async () => false,
      horizonWeeks: async () => 4,
      maskedTitle: () => "Busy",
    });
    expect(await service.verify("u1", [], NOW)).toEqual({
      missing: [],
      extra: [],
      different: [],
      providerCount: 0,
      events: [],
    });
  });
});
