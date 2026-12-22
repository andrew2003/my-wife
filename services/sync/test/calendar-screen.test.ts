import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  CalendarReconciliationResponseSchema,
  CalendarScreenReturnQuerySchema,
  CalendarStatusResponseSchema,
  DisconnectCalendarResponseSchema,
  SyncCalendarNowResponseSchema,
  type ActionItemReport,
  type CalendarProvider,
} from "@my-wife/contracts";
import {
  CalendarCoordinator,
  createApp,
  createCalendarAccountLabel,
  createCalendarConnection,
  createChosenProviders,
  diffEvents,
  InMemoryAppleCredentialStore,
  InMemoryChosenProviders,
  InMemoryLinkStore,
  selectContent,
  type CalendarContent,
  type CalendarSource,
  type GoogleOAuthClient,
  type ProviderCalendar,
  type ProviderEvent,
} from "../src";

// Wednesday 16 December 2026, 10:00 in Asia/Ho_Chi_Minh; its week is 14 to 20 December.
const NOW = new Date("2026-12-16T03:00:00.000Z");
const KEY = "k".repeat(32);
const PASSWORD = "abcd-efgh-ijkl-mnop";
const USER = { "x-user-id": "u1" };

const item = (id: string, kind: "block" | "routine", day: string): CalendarSource => ({
  id,
  kind,
  title: id,
  startsAt: `${day}T02:00:00.000Z`,
  endsAt: `${day}T03:00:00.000Z`,
});
const SOURCE = [
  item("b1", "block", "2026-12-14"),
  item("b2", "block", "2026-12-18"),
  item("r1", "routine", "2026-12-16"),
  item("b-next", "block", "2026-12-23"),
];

/** A provider with its own events; `stuck` never repairs, `broken` throws. */
function fakeProvider(initial: ProviderEvent[] = []) {
  const state = { events: [...initial], stuck: false, broken: false, reconciled: 0 };
  const calendar: ProviderCalendar = {
    upsert: async () => {},
    remove: async () => {},
    reconcile: async (_u, items) => {
      if (state.broken) throw new Error("google_failed secret-token");
      state.reconciled += 1;
      if (!state.stuck) state.events = items.map((i) => ({ ...i }));
    },
    verify: async (_u, items) => {
      if (state.broken) throw new Error("google_failed secret-token");
      return {
        providerCount: state.events.length,
        events: state.events,
        ...diffEvents(items, state.events),
      };
    },
  };
  return { calendar, state };
}

const oauth: GoogleOAuthClient = {
  buildAuthorizationUrl: ({ state }) => `https://accounts.example.test/auth?state=${state}`,
  exchangeCode: async () => ({ refreshToken: "refresh-secret", accessToken: "a" }),
  testWrite: async () => {},
  refreshAccessToken: async () => ({ accessToken: "a" }),
  revoke: async () => {
    throw new Error("revoking would also end the Sheets link");
  },
};

async function setup(opts: { content?: CalendarContent; source?: CalendarSource[] } = {}) {
  const links = new InMemoryLinkStore();
  const apple = new InMemoryAppleCredentialStore(KEY);
  const store = new InMemoryChosenProviders();
  const google = fakeProvider();
  const icloud = fakeProvider();
  const published: ActionItemReport[][] = [];
  const coordinator = new CalendarCoordinator({
    providers: { google: google.calendar, apple: icloud.calendar },
    chosen: createChosenProviders({
      store,
      setting: async (): Promise<CalendarProvider[]> => ["google", "apple"],
    }),
    source: async () => opts.source ?? SOURCE,
    content: async () => opts.content ?? { blocks: true, routines: true, reminder_minutes: 10 },
    autoIntervalMinutes: async () => 15,
    connected: createCalendarConnection({ links, apple }),
    accountLabel: createCalendarAccountLabel({ apple }),
    publishActionItems: async (_u, items) => void published.push(items),
  });
  const app = createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "silent" }), {
    chosenProviders: store,
    calendar: { coordinator, now: () => NOW },
    syncAuth: {
      google: oauth,
      store: links,
      hasConsent: async () => true,
      now: () => NOW,
      webUrl: "https://wife.example.test",
    },
    appleSetup: { credentials: apple, hasConsent: async () => true },
  });
  for (const target of ["calendar", "sheets"] as const) {
    await links.put({
      userId: "u1",
      target,
      state: "ready",
      pendingState: null,
      refreshTokenEnc: `sealed-${target}`,
      lastSyncedAt: null,
      maskTitles: false,
    });
  }
  await apple.save("u1", {
    appleId: "who@example.test",
    appPassword: PASSWORD,
    calendarUrl: "https://p1-caldav.icloud.com/x/my-wife/",
  });
  const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: USER, ...(payload ? { payload } : {}) });
  return { app, call, links, apple, google, icloud, coordinator, published };
}

describe("calendar status", () => {
  it("returns the next automatic sync and each account label, never a secret", async () => {
    const t = await setup();
    const before = CalendarStatusResponseSchema.parse(
      (await t.call("GET", "/sync/calendar/status")).json(),
    );
    expect(before.ok && before.data.nextAutoSyncAt).toBeNull();

    await t.coordinator.syncNow("u1", undefined, NOW);
    const res = await t.call("GET", "/sync/calendar/status");
    const body = CalendarStatusResponseSchema.parse(res.json());
    expect(body.ok && body.data).toMatchObject({
      nextAutoSyncAt: "2026-12-16T03:15:00.000Z",
      google: { connected: true, accountLabel: null },
      apple: { connected: true, accountLabel: "who@example.test" },
    });
    expect(res.body).not.toContain(PASSWORD);
    expect(res.body).not.toContain("sealed-");
    expect(res.body).not.toContain("icloud.com");
  });
});

describe("disconnect", () => {
  it.each(["google", "apple"] as const)(
    "removes only the calendar credentials of %s and raises no item",
    async (provider) => {
      const t = await setup();
      await t.coordinator.syncNow("u1", undefined, NOW);
      const res = await t.call("DELETE", `/sync/calendar/connections/${provider}`);
      expect(DisconnectCalendarResponseSchema.parse(res.json()).ok).toBe(true);

      const calendar = await t.links.get("u1", "calendar");
      const sheets = await t.links.get("u1", "sheets");
      expect(sheets).toMatchObject({ state: "ready", refreshTokenEnc: "sealed-sheets" });
      if (provider === "google") {
        expect(calendar).toMatchObject({ state: "unlinked", refreshTokenEnc: null });
        expect(await t.apple.load("u1")).not.toBeNull();
      } else {
        expect(await t.apple.load("u1")).toBeNull();
        expect(calendar).toMatchObject({ state: "ready" });
      }
      expect(await t.coordinator.openActionItems("u1")).toEqual([]);
      expect(t.published.at(-1)).toEqual([]);
      await t.coordinator.syncNow("u1", undefined, NOW);
      expect(t.published.at(-1)).toEqual([]);
      const table = (await t.call("GET", "/sync/calendar/reconciliation")).json();
      expect(Object.keys(table.data.providers)).toEqual([
        provider === "google" ? "apple" : "google",
      ]);
    },
  );

  it("joins the choice again when the calendar is connected again", async () => {
    const store = new InMemoryChosenProviders();
    const chosen = createChosenProviders({ store, setting: async () => ["google"] });
    await store.disconnect("u1", "google");
    expect(await chosen("u1")).toEqual([]);
    await store.add("u1", "google");
    expect(await chosen("u1")).toEqual(["google"]);
  });

  it("refuses an unknown provider and a call without a user", async () => {
    const t = await setup();
    expect((await t.call("DELETE", "/sync/calendar/connections/yahoo")).statusCode).toBe(400);
    const res = await t.app.inject({ method: "DELETE", url: "/sync/calendar/connections/google" });
    expect(res.statusCode).toBe(401);
  });
});

describe("reconciliation", () => {
  const read = async (t: Awaited<ReturnType<typeof setup>>) => {
    const res = await t.call("GET", "/sync/calendar/reconciliation");
    const body = CalendarReconciliationResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("error answer");
    return body.data;
  };

  it("counts this week per kind for web and each provider", async () => {
    const t = await setup();
    await t.coordinator.syncNow("u1", undefined, NOW);
    const data = await read(t);
    const cell = (count: number) => ({ count, differs: false });
    expect(data).toMatchObject({
      at: NOW.toISOString(),
      week: { firstDay: "2026-12-14", lastDay: "2026-12-20" },
      web: { blocks: 2, routines: 1, reminders: 2 },
      inSync: true,
    });
    expect(data?.providers.google).toMatchObject({
      failed: false,
      week: { blocks: cell(2), routines: cell(1), reminders: cell(2) },
      // Found before the repair, and repaired by the same sync.
      missing: 4,
      extra: 0,
      different: 0,
      repaired: 4,
      remaining: 0,
    });
  });

  it("has null reminder counts while reminders are off", async () => {
    const t = await setup({ content: { blocks: true, routines: true, reminder_minutes: 0 } });
    await t.coordinator.syncNow("u1", undefined, NOW);
    const data = await read(t);
    expect(data?.web.reminders).toBeNull();
    expect(data?.providers.google?.week?.reminders).toBeNull();
  });

  it("compares only: nothing is written, nothing repaired, no item raised", async () => {
    const t = await setup();
    await t.coordinator.syncNow("u1", undefined, NOW);
    t.google.state.events = t.google.state.events.filter((e) => e.id !== "b1");
    const published = t.published.length;
    const reconciled = t.google.state.reconciled;
    const res = await t.call("POST", "/sync/calendar/compare");
    const body = CalendarReconciliationResponseSchema.parse(res.json());
    expect(body.ok && body.data?.providers.google).toMatchObject({
      week: { blocks: { count: 1, differs: true }, routines: { count: 1, differs: false } },
      missing: 1,
      repaired: 0,
      remaining: 1,
      inSync: false,
    });
    expect(t.google.state.reconciled).toBe(reconciled);
    expect(t.published.length).toBe(published);
    expect(await t.coordinator.openActionItems("u1")).toEqual([]);
    expect((await read(t))?.inSync).toBe(false);
  });

  it("reports a mismatch outside this week in the totals only", async () => {
    const t = await setup();
    await t.coordinator.syncNow("u1", undefined, NOW);
    t.google.state.events = t.google.state.events.filter((e) => e.id !== "b-next");
    t.google.state.stuck = true;
    await t.coordinator.syncNow("u1", undefined, NOW);
    const row = (await read(t))?.providers.google;
    expect(row).toMatchObject({ missing: 1, remaining: 1, inSync: false });
    expect(row?.week?.blocks).toEqual({ count: 2, differs: false });
  });

  it("has no week counts and no error text for a failed provider", async () => {
    const t = await setup();
    t.google.state.broken = true;
    await t.coordinator.syncNow("u1", undefined, NOW);
    const res = await t.call("GET", "/sync/calendar/reconciliation");
    expect(res.json().data.providers.google).toMatchObject({ failed: true, week: null });
    expect(res.body).not.toContain("secret-token");
  });

  it("needs a user to compare", async () => {
    const t = await setup();
    const res = await t.app.inject({ method: "POST", url: "/sync/calendar/compare" });
    expect(res.statusCode).toBe(401);
  });
});

describe("sync now", () => {
  it("follows the contract and returns no provider error string", async () => {
    const t = await setup();
    t.google.state.broken = true;
    const res = await t.call("POST", "/sync/calendar/now", {});
    const body = SyncCalendarNowResponseSchema.parse(res.json());
    expect(res.json().data.results).toEqual([
      { provider: "google", ok: false, at: NOW.toISOString() },
      { provider: "apple", ok: true, at: NOW.toISOString() },
    ]);
    expect(body.ok).toBe(true);
    expect(res.body).not.toContain("secret-token");
  });

  it("answers a code, not the cause, when the whole run fails", async () => {
    const coordinator = new CalendarCoordinator({
      providers: {},
      chosen: async () => ["google"],
      source: async () => {
        throw new Error("schedule said secret-token");
      },
      content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
      autoIntervalMinutes: async () => 15,
    });
    const app = createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "silent" }), {
      calendar: { coordinator, now: () => NOW },
    });
    const res = await app.inject({ method: "POST", url: "/sync/calendar/now", headers: USER });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("sync_failed");
    expect(res.body).not.toContain("secret-token");
  });

  it("rejects an unknown field", async () => {
    const t = await setup();
    expect((await t.call("POST", "/sync/calendar/now", { provider: "x" })).statusCode).toBe(400);
    expect((await t.call("POST", "/sync/calendar/now", { all: true })).statusCode).toBe(400);
  });
});

describe("Google link started from the calendar screen", () => {
  const start = async (t: Awaited<ReturnType<typeof setup>>, extra: object) => {
    const res = await t.call("POST", "/sync/link/start", { target: "calendar", ...extra });
    return new URL(res.json().data.authorizationUrl).searchParams.get("state")!;
  };
  const back = async (t: Awaited<ReturnType<typeof setup>>, query: string) => {
    const res = await t.call("GET", `/sync/link/google/callback?${query}`);
    return new URL(String(res.headers.location));
  };

  it("returns to the calendar screen, on success and on refusal", async () => {
    const t = await setup();
    for (const [params, result] of [
      ["code=c", "connected"],
      ["error=access_denied", "failed"],
    ] as const) {
      const state = await start(t, { returnTo: "calendar" });
      const url = await back(t, `${params}&state=${state}`);
      expect(url.pathname).toBe("/schedule/calendar");
      const query = CalendarScreenReturnQuerySchema.parse(Object.fromEntries(url.searchParams));
      expect(query.result).toBe(result);
    }
  });

  it("returns to setup by default", async () => {
    const t = await setup();
    const state = await start(t, {});
    expect((await back(t, `code=c&state=${state}`)).pathname).toBe("/onboarding");
  });

  it("refuses a destination outside the enum", async () => {
    const t = await setup();
    const res = await t.call("POST", "/sync/link/start", {
      target: "calendar",
      returnTo: "https://evil.test",
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("reminders and action item links", () => {
  it("puts reminders on blocks only", () => {
    const items = selectContent(SOURCE, { blocks: true, routines: true, reminder_minutes: 10 });
    expect(items.map((i) => [i.id, i.reminderMinutes])).toEqual([
      ["b1", 10],
      ["b2", 10],
      ["r1", undefined],
      ["b-next", 10],
    ]);
  });

  it("links failed and mismatch items to the calendar screen", async () => {
    const t = await setup();
    t.google.state.broken = true;
    t.icloud.state.stuck = true;
    await t.coordinator.syncNow("u1", undefined, NOW);
    expect(t.published.at(-1)?.map((i) => [i.ref, i.link])).toEqual([
      ["calendar:google", "/schedule/calendar"],
      ["calendar:apple", "/schedule/calendar"],
    ]);
  });
});
