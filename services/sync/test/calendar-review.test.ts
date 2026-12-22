import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { ActionItemReport, CalendarProvider } from "@my-wife/contracts";
import {
  AppleCalendarProvider,
  CalendarCoordinator,
  CalendarSyncService,
  createApp,
  diffEvents,
  InMemoryAppleCredentialStore,
  InMemoryEventMap,
  type CalendarEventBody,
  type CalendarSource,
  type ProviderCalendar,
  type ProviderEvent,
} from "../src";

const NOW = new Date("2026-12-16T03:00:00.000Z");
const block = (id: string): CalendarSource => ({
  id,
  kind: "block",
  title: id,
  startsAt: "2026-12-17T02:00:00.000Z",
  endsAt: "2026-12-17T03:00:00.000Z",
});

function fakeProvider() {
  const state = { events: [] as ProviderEvent[], stuck: false, broken: false, reconciled: 0 };
  const calendar: ProviderCalendar = {
    upsert: async () => {},
    remove: async () => {},
    reconcile: async (_u, items) => {
      if (state.broken) throw new Error("google_calendar_list_failed_500");
      state.reconciled += 1;
      if (!state.stuck) state.events = items.map((i) => ({ ...i }));
    },
    verify: async (_u, items) => {
      if (state.broken) throw new Error("google_calendar_list_failed_500");
      return {
        providerCount: state.events.length,
        events: state.events,
        ...diffEvents(items, state.events),
      };
    },
  };
  return { calendar, state };
}

function build() {
  const google = fakeProvider();
  const apple = fakeProvider();
  const source = [block("b1")];
  const chosen: CalendarProvider[] = ["google", "apple"];
  const published: ActionItemReport[][] = [];
  const make = () =>
    new CalendarCoordinator({
      providers: { google: google.calendar, apple: apple.calendar },
      chosen: async () => [...chosen],
      source: async () => [...source],
      content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
      autoIntervalMinutes: async () => 15,
      connected: async () => true,
      publishActionItems: async (_u, items) => void published.push(items),
    });
  return { google, apple, source, chosen, published, make };
}

describe("a sync of one provider", () => {
  it("does not claim the other one is in sync after the web changed", async () => {
    const t = build();
    const c = t.make();
    await c.syncNow("u1", undefined, NOW);
    t.source.push(block("b2"));
    await c.syncNow("u1", "google", NOW);
    const view = (await c.view("u1"))!;
    expect(view.web.blocks).toBe(2);
    expect(view.providers.google).toMatchObject({ inSync: true });
    expect(view.providers.apple).toMatchObject({
      inSync: false,
      missing: 1,
      repaired: 0,
      week: { blocks: { count: 1, differs: true } },
    });
    expect(view.inSync).toBe(false);
    expect(t.apple.state.reconciled).toBe(1);
    // Not yet repaired is no problem to announce.
    expect(t.published.at(-1)).toEqual([]);
  });
});

describe("after a restart", () => {
  it("publishes no set that drops a provider not checked since start", async () => {
    const t = build();
    t.apple.state.broken = true;
    await t.make().syncNow("u1", undefined, NOW);
    expect(t.published.at(-1)?.map((i) => i.ref)).toEqual(["calendar:apple"]);
    const published = t.published.length;

    const restarted = t.make();
    await restarted.syncNow("u1", "google", NOW);
    await restarted.forget("u1", "google");
    expect(t.published.length).toBe(published);

    await restarted.syncNow("u1", undefined, NOW);
    expect(t.published.at(-1)?.map((i) => i.ref)).toEqual(["calendar:apple"]);
  });
});

describe("a sync running during a disconnect", () => {
  it("cannot bring the row back to the table", async () => {
    const t = build();
    const c = t.make();
    await c.syncNow("u1", undefined, NOW);
    t.chosen.pop();
    expect(Object.keys((await c.view("u1"))!.providers)).toEqual(["google"]);
    t.chosen.pop();
    expect(await c.view("u1")).toBeNull();
  });
});

describe("a different account connected again", () => {
  it("gets the events although the map already knows them", async () => {
    let remote = new Map<string, CalendarEventBody>();
    const service = new CalendarSyncService({
      client: {
        createEvent: async (_t, b) => void remote.set(b.id, b),
        updateEvent: async (_t, id, b) => void remote.set(id, b),
        deleteEvent: async (_t, id) => void remote.delete(id),
        listEvents: async () => [...remote.values()],
      },
      map: new InMemoryEventMap(),
      accessToken: async () => "t",
      maskTitles: async () => false,
      horizonWeeks: async () => 4,
      maskedTitle: () => "Busy",
    });
    await service.reconcile("u1", [block("b1")], NOW);
    remote = new Map();
    await service.reconcile("u1", [block("b1")], NOW);
    expect(remote.size).toBe(1);
  });
});

describe("compare only on Apple", () => {
  it("never creates the calendar", async () => {
    const methods: string[] = [];
    const credentials = new InMemoryAppleCredentialStore("k".repeat(32));
    await credentials.save("u1", {
      appleId: "me@icloud.com",
      appPassword: "abcd-efgh-ijkl-mnop",
      calendarUrl: "https://caldav.icloud.com/1/my-wife/",
    });
    const apple = new AppleCalendarProvider({
      fetch: async (_url, init) => {
        methods.push(init.method);
        return new Response(null, { status: 404 });
      },
      credentials,
      consent: async () => true,
      map: new InMemoryEventMap(),
      maskTitles: async () => false,
      horizonWeeks: async () => 2,
      maskedTitle: () => "Busy",
    });
    const coordinator = new CalendarCoordinator({
      providers: { apple },
      chosen: async () => ["apple"],
      source: async () => [],
      content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
      autoIntervalMinutes: async () => 15,
    });
    await coordinator.compare("u1", NOW);
    expect(methods).toEqual(["REPORT"]);
  });
});

describe("failures are logged by code only", () => {
  it.each([
    ["google_calendar_list_failed_500", "google_calendar_list_failed_500"],
    ["token abc-secret refused", "Error"],
  ])("%s", async (message, code) => {
    const logs: string[] = [];
    const logStream = new PassThrough();
    logStream.on("data", (chunk) => logs.push(String(chunk)));
    const coordinator = new CalendarCoordinator({
      providers: {},
      chosen: async () => ["google"],
      source: async () => {
        throw new Error(message);
      },
      content: async () => ({ blocks: true, routines: true, reminder_minutes: 0 }),
      autoIntervalMinutes: async () => 15,
    });
    const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "info" }), {
      logStream,
      calendar: { coordinator, now: () => NOW },
    });
    for (const url of ["/sync/calendar/now", "/sync/calendar/compare"]) {
      logs.length = 0;
      await app.inject({ method: "POST", url, headers: { "x-user-id": "u1" } });
      expect(logs.join("")).toContain(`"code":"${code}"`);
      expect(logs.join("")).not.toContain("abc-secret");
    }
  });
});
