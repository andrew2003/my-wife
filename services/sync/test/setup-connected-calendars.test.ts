import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { loadConfig } from "@my-wife/config";
import {
  CalendarProviderRouter,
  InMemoryChosenProviders,
  InMemoryLinkStore,
  createApp,
  createChosenProviders,
  createDemoCalendar,
  createGoogleCalendarOAuthClient,
  type ProviderCalendar,
} from "../src/index";

const NOW = new Date("2026-12-17T03:00:00Z");
const ITEM = {
  id: "task-1",
  title: "Write report",
  startsAt: "2026-12-18T02:00:00Z",
  endsAt: "2026-12-18T03:00:00Z",
};

describe("calendars connected during setup join sync.calendar_providers", () => {
  it("includes a connected provider next to the saved setting, once", async () => {
    const store = new InMemoryChosenProviders();
    const chosen = createChosenProviders({ store, setting: async () => ["apple"] });
    expect(await chosen("u1")).toEqual(["apple"]);
    await store.add("u1", "google");
    await store.add("u1", "google");
    await store.add("u1", "apple");
    expect((await chosen("u1")).sort()).toEqual(["apple", "google"]);
    expect(await chosen("u2")).toEqual(["apple"]);
  });

  it("writes schedule changes to the connected calendar", async () => {
    const store = new InMemoryChosenProviders();
    const calls: string[] = [];
    const google: ProviderCalendar = {
      upsert: async (u, i) => void calls.push(`google:${u}:${i.id}`),
      remove: async () => {},
      reconcile: async () => {},
    };
    const router = new CalendarProviderRouter({
      providers: { google },
      chosen: createChosenProviders({ store, setting: async () => [] }),
    });
    await router.upsert("u1", ITEM, NOW);
    expect(calls).toEqual([]);
    await store.add("u1", "google");
    await router.upsert("u1", ITEM, NOW);
    expect(calls).toEqual(["google:u1:task-1"]);
  });

  it("records Google after a successful setup callback and not after a failed one", async () => {
    const store = new InMemoryChosenProviders();
    let fail = false;
    const fetchFn = async (url: string) => {
      if (url.endsWith("/token"))
        return fail
          ? Response.json({ error: "x" }, { status: 400 })
          : Response.json({ refresh_token: "r", access_token: "a" });
      if (url.endsWith("/calendars")) return Response.json({ id: "cal@group" });
      return Response.json({});
    };
    const app = await createApp(loadConfig({ SESSION_SECRET: "k".repeat(32) }), {
      logStream: new PassThrough(),
      chosenProviders: store,
      syncAuth: {
        store: new InMemoryLinkStore(),
        google: createGoogleCalendarOAuthClient({
          clientId: "id",
          clientSecret: "s",
          redirectUri: "https://w.test/cb",
          fetch: fetchFn,
          now: () => NOW,
          calendarName: "My Wife",
          testEventTitle: "T",
        }),
        hasConsent: async () => true,
        now: () => NOW,
        webUrl: "https://w.test",
      },
    });
    const run = async () => {
      const start = await app.inject({
        method: "POST",
        url: "/sync/link/start",
        headers: { "x-user-id": "u1" },
        payload: { target: "calendar" },
      });
      const state = new URL(start.json().data.authorizationUrl).searchParams.get("state")!;
      await app.inject({
        method: "GET",
        url: `/sync/link/google/callback?code=c&state=${state}`,
        headers: { "x-user-id": "u1" },
      });
    };
    fail = true;
    await run();
    expect(await store.list("u1")).toEqual([]);
    fail = false;
    await run();
    expect(await store.list("u1")).toEqual(["google"]);
  });

  async function composed(failToken = false) {
    const store = new InMemoryChosenProviders();
    const links = new InMemoryLinkStore();
    const reconciled: string[] = [];
    const google: ProviderCalendar = {
      upsert: async () => {},
      remove: async () => {},
      reconcile: async (u) => void reconciled.push(u),
      verify: async () => ({ providerCount: 0, missing: [], extra: [], different: [] }),
    };
    const coordinator = createDemoCalendar({
      links,
      providers: { google },
      chosen: [],
      chosenStore: store,
    });
    const fetchFn = async (url: string) => {
      if (url.endsWith("/token"))
        return failToken
          ? Response.json({ error: "x" }, { status: 400 })
          : Response.json({ refresh_token: "r", access_token: "a" });
      if (url.endsWith("/calendars")) return Response.json({ id: "cal@group" });
      return Response.json({});
    };
    const app = await createApp(loadConfig({ SESSION_SECRET: "k".repeat(32) }), {
      logStream: new PassThrough(),
      chosenProviders: store,
      calendar: { coordinator },
      syncAuth: {
        store: links,
        google: createGoogleCalendarOAuthClient({
          clientId: "id",
          clientSecret: "s",
          redirectUri: "https://w.test/cb",
          fetch: fetchFn,
          now: () => NOW,
          calendarName: "My Wife",
          testEventTitle: "T",
        }),
        hasConsent: async () => true,
        now: () => NOW,
        webUrl: "https://w.test",
      },
    } as never);
    const connect = async (target: "calendar" | "sheets") => {
      const start = await app.inject({
        method: "POST",
        url: "/sync/link/start",
        headers: { "x-user-id": "u1" },
        payload: { target },
      });
      const state = new URL(start.json().data.authorizationUrl).searchParams.get("state")!;
      await app.inject({
        method: "GET",
        url: `/sync/link/google/callback?code=c&state=${state}`,
        headers: { "x-user-id": "u1" },
      });
    };
    return { coordinator, reconciled, connect, store };
  }

  it("syncs to Google through the real composition once it connected in setup", async () => {
    const t = await composed();
    await expect(t.coordinator.syncNow("u1", "google", NOW)).rejects.toThrow("provider_not_chosen");
    await t.connect("calendar");
    await t.coordinator.syncNow("u1", "google", NOW);
    expect(t.reconciled).toEqual(["u1"]);
  });

  it("does not choose Google when only the sheets target connected", async () => {
    const t = await composed();
    await t.connect("sheets");
    expect(await t.store.list("u1")).toEqual([]);
    await expect(t.coordinator.syncNow("u1", "google", NOW)).rejects.toThrow("provider_not_chosen");
  });
});
