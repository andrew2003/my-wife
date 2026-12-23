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
const block: CalendarSource = {
  id: "b1",
  kind: "block",
  title: "Study",
  startsAt: "2026-12-17T02:00:00.000Z",
  endsAt: "2026-12-17T03:00:00.000Z",
};
const CONTENT = { blocks: true, routines: true, reminder_minutes: 10 };

const settings = {
  maskTitles: async () => false,
  horizonWeeks: async () => 4,
  maskedTitle: () => "Busy",
};

function coordinatorOver(provider: CalendarProvider, calendar: ProviderCalendar) {
  return new CalendarCoordinator({
    providers: { [provider]: calendar },
    chosen: async () => [provider],
    source: async () => [block],
    content: async () => CONTENT,
    autoIntervalMinutes: async () => 15,
  });
}

/** A Google-like calendar held in memory. */
function googleFake() {
  const remote = new Map<string, CalendarEventBody>();
  const writes: string[] = [];
  const service = new CalendarSyncService({
    client: {
      createEvent: async (_t, b) => {
        writes.push(b.id);
        remote.set(b.id, b);
      },
      updateEvent: async (_t, id, b) => {
        writes.push(id);
        remote.set(id, b);
      },
      deleteEvent: async (_t, id) => void remote.delete(id),
      listEvents: async () => [...remote.values()],
    },
    map: new InMemoryEventMap(),
    accessToken: async () => "t",
    ...settings,
  });
  return { remote, writes, service };
}

describe("an event edited in Google", () => {
  it.each<[string, Partial<CalendarEventBody>]>([
    ["title", { title: "Party" }],
    ["start", { startsAt: "2026-12-17T05:00:00.000Z" }],
    ["end", { endsAt: "2026-12-17T09:00:00.000Z" }],
    ["reminder", { reminderMinutes: 60 }],
  ])("has its %s restored by the next sync and reported", async (_name, edit) => {
    const g = googleFake();
    const c = coordinatorOver("google", g.service);
    await c.syncNow("u1", undefined, NOW);
    const [id, original] = [...g.remote.entries()][0]!;
    g.remote.set(id, { ...original, ...edit });
    await c.runDue(["u1"], new Date(NOW.getTime() + 15 * 60_000));
    expect(g.remote.get(id)).toEqual(original);
    expect(c.reconciliation("u1")?.providers.google).toMatchObject({
      differences: { missing: [], extra: [], different: ["b1"] },
      repaired: 1,
      inSync: true,
    });
  });

  it("is the only one written, and an event the app did not create is left alone", async () => {
    const g = googleFake();
    const c = coordinatorOver("google", g.service);
    await c.syncNow("u1", undefined, NOW);
    const own = { id: "abc123", title: "Mine", startsAt: block.startsAt, endsAt: block.endsAt };
    g.remote.set(own.id, own);
    g.writes.length = 0;
    await c.syncNow("u1", undefined, NOW);
    expect(g.writes).toEqual([]);
    expect(g.remote.get(own.id)).toEqual(own);
  });
});

describe("an event edited in Apple", () => {
  it.each([
    ["the title", (ics: string) => ics.replace("SUMMARY:Study", "SUMMARY:Party")],
    [
      "the time with a time zone",
      (ics: string) => ics.replace(/DTSTART:\S+/, "DTSTART;TZID=Asia/Ho_Chi_Minh:20261217T120000"),
    ],
  ])("is restored after a change of %s", async (_name, edit) => {
    const files = new Map<string, string>();
    const credentials = new InMemoryAppleCredentialStore("k".repeat(32));
    await credentials.save("u1", {
      appleId: "me@icloud.com",
      appPassword: "abcd-efgh-ijkl-mnop",
      calendarUrl: "https://caldav.icloud.com/1/my-wife/",
    });
    const apple = new AppleCalendarProvider({
      fetch: async (url, init) => {
        if (init.method === "REPORT") {
          const xml = [...files.values()].map((f) => `<c:calendar-data>${f}</c:calendar-data>`);
          return new Response(xml.join(""), { status: 207 });
        }
        if (init.method === "PUT") {
          if (init.headers["If-None-Match"] && files.has(url)) {
            return new Response(null, { status: 412 });
          }
          files.set(url, init.body);
        }
        return new Response(null, { status: 201 });
      },
      credentials,
      consent: async () => true,
      map: new InMemoryEventMap(),
      ...settings,
    });
    const c = coordinatorOver("apple", apple);
    await c.syncNow("u1", undefined, NOW);
    const [url, original] = [...files.entries()][0]!;
    files.set(url, edit(original));
    expect(files.get(url)).not.toBe(original);
    await c.syncNow("u1", undefined, NOW);
    expect(files.get(url)).toBe(original);
    expect(c.reconciliation("u1")?.providers.apple).toMatchObject({ repaired: 1, inSync: true });
  });
});

function fakeProvider(name: CalendarProvider) {
  const state = { events: [] as ProviderEvent[], broken: "" as string, reconciled: 0 };
  const calendar: ProviderCalendar = {
    upsert: async () => {},
    remove: async () => {},
    reconcile: async (_u, items) => {
      if (state.broken) throw new Error(state.broken);
      state.reconciled += 1;
      state.events = items.map((i) => ({ ...i }));
    },
    verify: async (_u, items) => {
      if (state.broken) throw new Error(state.broken);
      return { providerCount: state.events.length, ...diffEvents(items, state.events) };
    },
  };
  return { name, calendar, state };
}

function twoProviders() {
  const google = fakeProvider("google");
  const apple = fakeProvider("apple");
  const published: ActionItemReport[][] = [];
  const make = () =>
    new CalendarCoordinator({
      providers: { google: google.calendar, apple: apple.calendar },
      chosen: async () => ["google", "apple"],
      source: async () => [block],
      content: async () => CONTENT,
      autoIntervalMinutes: async () => 15,
      connected: async () => true,
      publishActionItems: async (_u, items) => void published.push(items),
    });
  const refs = () => published.at(-1)?.map((i) => i.ref);
  return { google, apple, published, refs, make };
}

describe("sync now for one provider as the first sync after a restart", () => {
  it("publishes a new failure and keeps the other provider's open problem", async () => {
    const t = twoProviders();
    t.apple.state.broken = "caldav_report_failed_500";
    await t.make().syncNow("u1", undefined, NOW);
    t.google.state.broken = "google_calendar_list_failed_500";

    await t.make().syncNow("u1", "google", NOW);
    expect(t.refs()).toEqual(["calendar:google", "calendar:apple"]);
    expect(t.apple.state.reconciled).toBe(0);
  });

  it("publishes a new failure when the other provider is in sync", async () => {
    const t = twoProviders();
    await t.make().syncNow("u1", undefined, NOW);
    t.google.state.broken = "google_calendar_list_failed_500";

    await t.make().syncNow("u1", "google", NOW);
    expect(t.refs()).toEqual(["calendar:google"]);
    expect(t.apple.state.reconciled).toBe(1);
  });
});

describe("a provider error during sync now", () => {
  it.each([
    ["google_calendar_update_failed_500", "google_calendar_update_failed_500"],
    ["token abc-secret refused for Study", "Error"],
  ])("logs a code for '%s'", async (message, code) => {
    const logs: string[] = [];
    const logStream = new PassThrough();
    logStream.on("data", (chunk) => logs.push(String(chunk)));
    const t = twoProviders();
    t.google.state.broken = message;
    const app = createApp(loadConfig({ SESSION_SECRET: "k".repeat(32), LOG_LEVEL: "info" }), {
      logStream,
      calendar: { coordinator: t.make(), now: () => NOW },
    });
    const res = await app.inject({
      method: "POST",
      url: "/sync/calendar/now",
      headers: { "x-user-id": "u1" },
    });
    expect(res.statusCode).toBe(200);
    const out = logs.join("");
    expect(out).toContain(`"code":"${code}"`);
    expect(out).toContain('"provider":"google"');
    expect(out).not.toContain("abc-secret");
    expect(out).not.toContain("Study");
    await app.close();
  });
});
