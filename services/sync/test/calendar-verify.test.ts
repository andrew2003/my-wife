import { describe, expect, it } from "vitest";
import {
  AppleCalendarProvider,
  CalendarCoordinator,
  CalendarSyncService,
  GoogleCalendarClient,
  InMemoryAppleCredentialStore,
  InMemoryEventMap,
  externalEventId,
  type CalendarClient,
  type CalendarEventBody,
  type CalendarItem,
  type CalendarSource,
  type ProviderCalendar,
} from "../src";

const NOW = new Date("2026-11-27T00:00:00Z");
const TASK: CalendarItem = {
  id: "task-1",
  title: "Write report",
  startsAt: "2026-11-30T02:00:00Z",
  endsAt: "2026-11-30T03:00:00Z",
  reminderMinutes: 10,
};

function googleSetup(opts: { mask?: boolean } = {}) {
  const remote = new Map<string, CalendarEventBody>();
  const client: CalendarClient = {
    async createEvent(_t, b) {
      remote.set(b.id, b);
    },
    async updateEvent(_t, id, b) {
      remote.set(id, { ...b, id });
    },
    async deleteEvent(_t, id) {
      remote.delete(id);
    },
    async listEvents() {
      return [...remote.values()];
    },
  };
  const svc = new CalendarSyncService({
    client,
    map: new InMemoryEventMap(),
    accessToken: async () => "tok",
    maskTitles: async () => opts.mask ?? false,
    horizonWeeks: async () => 2,
    maskedTitle: () => "Busy",
  });
  return { svc, remote };
}

describe("google verify", () => {
  it("reports the provider's events and no difference after a sync", async () => {
    const { svc } = googleSetup();
    await svc.reconcile("u1", [TASK], NOW);
    expect(await svc.verify("u1", [TASK], NOW)).toEqual({
      missing: [],
      extra: [],
      different: [],
      providerCount: 1,
      events: [expect.anything()],
    });
  });

  it("finds a missing, an extra and an edited event by entity id", async () => {
    const { svc, remote } = googleSetup();
    const two = { ...TASK, id: "task-2" };
    await svc.reconcile("u1", [TASK, two], NOW);
    remote.delete(externalEventId("task-2"));
    remote.set("stray", { ...TASK, id: "stray" });
    remote.set(externalEventId("task-1"), { ...TASK, id: externalEventId("task-1"), title: "x" });
    const v = await svc.verify("u1", [TASK, two], NOW);
    expect(v).toMatchObject({ missing: ["task-2"], extra: ["stray"], different: ["task-1"] });
  });

  it("compares masked titles and ignores items beyond the horizon", async () => {
    const { svc } = googleSetup({ mask: true });
    const far = { ...TASK, id: "far", startsAt: "2027-03-01T02:00:00Z" };
    await svc.reconcile("u1", [TASK, far], NOW);
    const v = await svc.verify("u1", [TASK, far], NOW);
    expect(v).toMatchObject({ missing: [], extra: [], different: [], providerCount: 1 });
  });
});

describe("google http client", () => {
  it("lists events across pages with the bearer token", async () => {
    const urls: string[] = [];
    const client = new GoogleCalendarClient({
      calendarId: "cal",
      fetch: async (url, init) => {
        urls.push(url);
        expect(init.headers.Authorization).toBe("Bearer tok");
        const page2 = url.includes("pageToken=p2");
        return new Response(
          JSON.stringify({
            items: [
              {
                id: page2 ? "b" : "a",
                summary: "S",
                start: { dateTime: "2026-11-30T09:00:00+07:00" },
                end: { dateTime: "2026-11-30T10:00:00+07:00" },
                reminders: { overrides: [{ method: "popup", minutes: 5 }] },
              },
            ],
            ...(page2 ? {} : { nextPageToken: "p2" }),
          }),
          { status: 200 },
        );
      },
    });
    const events = await client.listEvents("tok");
    expect(events.map((e) => e.id)).toEqual(["a", "b"]);
    expect(events[0]).toMatchObject({
      title: "S",
      startsAt: "2026-11-30T02:00:00.000Z",
      reminderMinutes: 5,
    });
    expect(urls).toHaveLength(2);
  });
});

const CREDS = {
  appleId: "me@icloud.com",
  appPassword: "abcd-efgh-ijkl-mnop",
  calendarUrl: "https://caldav.icloud.com/123/calendars/my-wife/",
};

async function appleSetup() {
  const remote = new Map<string, string>();
  const fetchFn = async (url: string, init: any) => {
    if (init.method === "MKCALENDAR") return new Response(null, { status: 201 });
    if (init.method === "PUT") {
      remote.set(url, init.body);
      return new Response(null, { status: 201 });
    }
    if (init.method === "DELETE") {
      remote.delete(url);
      return new Response(null, { status: 204 });
    }
    if (init.method === "REPORT") {
      expect(init.headers.Depth).toBe("1");
      const parts = [...remote.values()].map(
        (ics) =>
          `<d:response><d:propstat><d:prop><c:calendar-data>${ics
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")}</c:calendar-data></d:prop></d:propstat></d:response>`,
      );
      return new Response(`<d:multistatus xmlns:d="DAV:">${parts.join("")}</d:multistatus>`, {
        status: 207,
      });
    }
    return new Response(null, { status: 500 });
  };
  const store = new InMemoryAppleCredentialStore("test-secret-test-secret-test-secret");
  await store.save("u1", CREDS);
  const provider = new AppleCalendarProvider({
    fetch: fetchFn,
    credentials: store,
    consent: async () => true,
    map: new InMemoryEventMap(),
    maskTitles: async () => false,
    horizonWeeks: async () => 2,
    maskedTitle: () => "Busy",
  });
  return { provider, remote };
}

describe("apple verify", () => {
  it("reads the CalDAV events back and finds no difference after a sync", async () => {
    const { provider } = await appleSetup();
    const task = { ...TASK, title: "Write, report; ok" };
    await provider.reconcile("u1", [task], NOW);
    expect(await provider.verify("u1", [task], NOW)).toEqual({
      missing: [],
      extra: [],
      different: [],
      providerCount: 1,
      events: [expect.anything()],
    });
  });

  it("finds an event edited in the calendar", async () => {
    const { provider, remote } = await appleSetup();
    await provider.reconcile("u1", [TASK], NOW);
    for (const [k, v] of remote) remote.set(k, v.replace("SUMMARY:Write report", "SUMMARY:Edited"));
    const v = await provider.verify("u1", [TASK], NOW);
    expect(v.different).toEqual(["task-1"]);
  });

  it("throws when the provider cannot be read", async () => {
    const { provider } = await appleSetup();
    // no credentials for this user
    await expect(provider.verify("nobody", [TASK], NOW)).rejects.toThrow();
  });
});

describe("coordinator with real verify", () => {
  const SOURCE: CalendarSource[] = [{ ...TASK, kind: "block" }];
  function build(chosenRef: { v: ("google" | "apple")[] }) {
    const g = googleSetup();
    const google: ProviderCalendar = g.svc;
    const failing: ProviderCalendar = {
      upsert: async () => {},
      remove: async () => {},
      reconcile: async () => {},
      verify: async () => {
        throw new Error("cannot read");
      },
    };
    return new CalendarCoordinator({
      providers: { google, apple: failing },
      chosen: async () => chosenRef.v,
      source: async () => SOURCE,
      content: async () => ({ blocks: true, routines: true, reminder_minutes: 10 }),
      autoIntervalMinutes: async () => 15,
    });
  }

  it("a successful sync is in sync with no action item and counts the provider's events", async () => {
    const c = build({ v: ["google"] });
    await c.syncNow("u1", undefined, NOW);
    expect(c.actionItems("u1")).toEqual([]);
    expect(c.reconciliation("u1")?.providers.google).toMatchObject({
      providerCount: 1,
      inSync: true,
    });
  });

  it("drops the row and action item of a provider the user unchose", async () => {
    const chosen = { v: ["google", "apple"] as ("google" | "apple")[] };
    const c = build(chosen);
    await c.syncNow("u1", undefined, NOW);
    expect(c.actionItems("u1").map((a) => a.ref)).toEqual(["calendar:apple"]);
    chosen.v = ["google"];
    await c.syncNow("u1", undefined, NOW);
    expect(c.actionItems("u1")).toEqual([]);
    expect(Object.keys(c.reconciliation("u1")!.providers)).toEqual(["google"]);
  });

  it("shows no report as proof when nothing is chosen", async () => {
    const chosen = { v: ["google"] as ("google" | "apple")[] };
    const c = build(chosen);
    await c.syncNow("u1", undefined, NOW);
    chosen.v = [];
    await c.syncNow("u1", undefined, NOW);
    expect(c.reconciliation("u1")).toBeUndefined();
    expect(c.actionItems("u1")).toEqual([]);
  });
});
