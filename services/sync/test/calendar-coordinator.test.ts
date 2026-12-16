import { describe, expect, it } from "vitest";
import { SETTINGS, type CalendarProvider } from "@my-wife/contracts";
import {
  AppleCalendarProvider,
  CalendarCoordinator,
  selectContent,
  startCalendarTimer,
  toGoogleEvent,
  toIcs,
  CalendarSyncService,
  InMemoryAppleCredentialStore,
  InMemoryEventMap,
  type CalendarClient,
  type CalendarContent,
  type CalendarSource,
  type ProviderCalendar,
} from "../src";

const T0 = new Date("2026-11-27T00:00:00Z");
const min = (m: number) => new Date(T0.getTime() + m * 60_000);

const SOURCE: CalendarSource[] = [
  {
    id: "task-1",
    kind: "block",
    title: "Write",
    startsAt: "2026-11-30T02:00:00Z",
    endsAt: "2026-11-30T03:00:00Z",
  },
  {
    id: "rb-1",
    kind: "routine",
    title: "Run",
    startsAt: "2026-11-30T05:00:00Z",
    endsAt: "2026-11-30T06:00:00Z",
  },
];

function fakeProvider(name: string, log: string[], fail = false): ProviderCalendar {
  return {
    upsert: async () => {},
    remove: async () => {},
    reconcile: async (u, items) => {
      log.push(`${name}:${u}:${items.map((i) => `${i.id}/${i.reminderMinutes ?? "-"}`).join(",")}`);
      if (fail) throw new Error("boom");
    },
  };
}

function setup(
  opts: {
    content?: CalendarContent;
    interval?: number;
    chosen?: CalendarProvider[];
    failApple?: boolean;
  } = {},
) {
  const log: string[] = [];
  const coordinator = new CalendarCoordinator({
    providers: {
      google: fakeProvider("google", log),
      apple: fakeProvider("apple", log, opts.failApple),
    },
    chosen: async () => opts.chosen ?? ["google", "apple"],
    source: async () => SOURCE,
    content: async () => opts.content ?? { blocks: true, routines: true, reminder_minutes: 10 },
    autoIntervalMinutes: async () => opts.interval ?? 15,
  });
  return { coordinator, log };
}

describe("settings", () => {
  it("has the documented defaults", () => {
    expect(SETTINGS["sync.calendar_auto_interval_minutes"].default).toBe(15);
    expect(SETTINGS["sync.calendar_content"].default).toEqual({
      blocks: true,
      routines: true,
      reminder_minutes: 10,
    });
    expect(SETTINGS["sync.calendar_auto_interval_minutes"].schema.safeParse(0).success).toBe(false);
  });
});

describe("stable id shared by both providers", () => {
  it("Google and Apple use the same external id for one block", async () => {
    const googleIds: string[] = [];
    const client: CalendarClient = {
      createEvent: async (_t, b) => void googleIds.push(b.id),
      updateEvent: async () => {},
      deleteEvent: async () => {},
    };
    const google = new CalendarSyncService({
      client,
      map: new InMemoryEventMap(),
      accessToken: async () => "tok",
      maskTitles: async () => false,
      horizonWeeks: async () => 4,
      maskedTitle: () => "Busy",
    });
    const puts: string[] = [];
    const apple = new AppleCalendarProvider({
      fetch: async (url: string, init: { method: string }) => {
        if (init.method === "PUT") puts.push(url);
        return new Response(null, { status: 201 });
      },
      credentials: (() => {
        const s = new InMemoryAppleCredentialStore("secret-secret-secret-secret-1234");
        void s.save("u1", {
          appleId: "a",
          appPassword: "p",
          calendarUrl: "https://cal.example/c/",
        });
        return s;
      })(),
      consent: async () => true,
      map: new InMemoryEventMap(),
      maskTitles: async () => false,
      horizonWeeks: async () => 4,
      maskedTitle: () => "Busy",
    });
    const item = {
      id: "task-1",
      title: "Write",
      startsAt: "2026-11-30T02:00:00Z",
      endsAt: "2026-11-30T03:00:00Z",
    };
    await google.upsert("u1", item, T0);
    await apple.upsert("u1", item, T0);
    expect(googleIds).toHaveLength(1);
    expect(puts).toEqual([`https://cal.example/c/${googleIds[0]}.ics`]);
  });
});

describe("content setting", () => {
  it.each([
    [{ blocks: true, routines: true, reminder_minutes: 10 }, ["task-1/10", "rb-1/10"]],
    [{ blocks: true, routines: false, reminder_minutes: 10 }, ["task-1/10"]],
    [{ blocks: false, routines: true, reminder_minutes: 0 }, ["rb-1/-"]],
    [{ blocks: false, routines: false, reminder_minutes: 5 }, []],
  ] as [CalendarContent, string[]][])(
    "pushes %j the same to both providers",
    async (content, ids) => {
      const { coordinator, log } = setup({ content });
      await coordinator.syncNow("u1", undefined, T0);
      expect(log).toEqual([`google:u1:${ids.join(",")}`, `apple:u1:${ids.join(",")}`]);
    },
  );
});

describe("automatic interval and sync now", () => {
  it.each([
    [15, 14, false],
    [15, 15, true],
    [60, 30, false],
    [60, 61, true],
  ])("interval %i, after %i minutes -> runs %s", async (interval, after, runs) => {
    const { coordinator, log } = setup({ interval });
    await coordinator.syncNow("u1", undefined, T0);
    log.length = 0;
    await coordinator.runDue(["u1"], min(after));
    expect(log.length > 0).toBe(runs);
  });

  it("runs the first time without waiting", async () => {
    const { coordinator, log } = setup();
    await coordinator.runDue(["u1"], T0);
    expect(log).toHaveLength(2);
  });

  it("sync now of one provider ignores the interval and touches only that provider", async () => {
    const { coordinator, log } = setup();
    await coordinator.syncNow("u1", undefined, T0);
    log.length = 0;
    const r = await coordinator.syncNow("u1", "apple", min(1));
    expect(log).toEqual(["apple:u1:task-1/10,rb-1/10"]);
    expect(r).toEqual([{ provider: "apple", ok: true, at: min(1).toISOString() }]);
  });

  it("refuses a provider the user did not choose", async () => {
    const { coordinator, log } = setup({ chosen: ["google"] });
    await expect(coordinator.syncNow("u1", "apple", T0)).rejects.toThrow("provider_not_chosen");
    expect(log).toEqual([]);
  });

  it("one failing provider does not stop the other and is reported", async () => {
    const { coordinator, log } = setup({ failApple: true });
    const r = await coordinator.syncNow("u1", undefined, T0);
    expect(log).toHaveLength(2);
    expect(r.map((x) => [x.provider, x.ok])).toEqual([
      ["google", true],
      ["apple", false],
    ]);
    expect(coordinator.status("u1").apple).toMatchObject({ ok: false, error: "boom" });
    expect(coordinator.status("u1").google).toMatchObject({ ok: true });
  });
});

describe("routes", () => {
  it("POST /sync/calendar/now syncs now; an unchosen provider is 409", async () => {
    const { loadConfig } = await import("@my-wife/config");
    const { createApp } = await import("../src");
    const { coordinator, log } = setup({ chosen: ["google"] });
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        calendar: { coordinator, now: () => T0 },
      },
    );
    const ok = await app.inject({
      method: "POST",
      url: "/sync/calendar/now",
      headers: { "x-user-id": "u1" },
      payload: {},
    });
    expect(ok.statusCode).toBe(200);
    expect(log).toHaveLength(1);
    const no = await app.inject({
      method: "POST",
      url: "/sync/calendar/now",
      headers: { "x-user-id": "u1" },
      payload: { provider: "apple" },
    });
    expect(no.statusCode).toBe(409);
    const bad = await app.inject({
      method: "POST",
      url: "/sync/calendar/now",
      payload: { provider: "x" },
    });
    expect(bad.statusCode).toBe(400);
    const st = await app.inject({
      method: "GET",
      url: "/sync/calendar/status",
      headers: { "x-user-id": "u1" },
    });
    expect(st.json().data.google.lastResult).toBe("ok");
  });
});

describe("reminders", () => {
  const BODY = {
    id: "ab",
    title: "Write",
    startsAt: "2026-11-30T02:00:00Z",
    endsAt: "2026-11-30T03:00:00Z",
  };

  it("Google event carries a popup override only when minutes > 0", () => {
    expect(toGoogleEvent({ ...BODY, reminderMinutes: 10 }).reminders).toEqual({
      useDefault: false,
      overrides: [{ method: "popup", minutes: 10 }],
    });
    expect(toGoogleEvent({ ...BODY, reminderMinutes: 0 }).reminders.overrides).toEqual([]);
    expect(toGoogleEvent(BODY).reminders.overrides).toEqual([]);
  });

  it("toIcs writes a VALARM TRIGGER, and none for 0", () => {
    expect(toIcs({ ...BODY, reminderMinutes: 15 }, T0)).toContain("TRIGGER:-PT15M");
    expect(toIcs({ ...BODY, reminderMinutes: 15 }, T0)).toContain("BEGIN:VALARM");
    expect(toIcs({ ...BODY, reminderMinutes: 0 }, T0)).not.toContain("VALARM");
    expect(toIcs(BODY, T0)).not.toContain("VALARM");
  });

  it("a changed reminder updates the event once, an unchanged one does not", async () => {
    const calls: string[] = [];
    const client: CalendarClient = {
      createEvent: async () => void calls.push("create"),
      updateEvent: async () => void calls.push("update"),
      deleteEvent: async () => {},
    };
    const svc = new CalendarSyncService({
      client,
      map: new InMemoryEventMap(),
      accessToken: async () => "t",
      maskTitles: async () => false,
      horizonWeeks: async () => 4,
      maskedTitle: () => "Busy",
    });
    const item = {
      id: "t1",
      title: "W",
      startsAt: "2026-11-30T02:00:00Z",
      endsAt: "2026-11-30T03:00:00Z",
    };
    await svc.upsert("u", { ...item, reminderMinutes: 10 }, T0);
    await svc.upsert("u", { ...item, reminderMinutes: 10 }, T0);
    await svc.upsert("u", { ...item, reminderMinutes: 5 }, T0);
    await svc.upsert("u", item, T0);
    expect(calls).toEqual(["create", "update", "update"]);
  });
});

describe("selectContent", () => {
  it("filters by kind and adds the reminder to each kept item", () => {
    const items = selectContent(SOURCE, { blocks: false, routines: true, reminder_minutes: 7 });
    expect(items).toEqual([
      {
        id: "rb-1",
        title: "Run",
        startsAt: "2026-11-30T05:00:00Z",
        endsAt: "2026-11-30T06:00:00Z",
        reminderMinutes: 7,
      },
    ]);
    expect(
      selectContent(SOURCE, { blocks: true, routines: false, reminder_minutes: 0 })[0],
    ).not.toHaveProperty("reminderMinutes");
  });
});

describe("automatic timer", () => {
  it("ticks runDue with the clock, respects each user's interval and stops", async () => {
    const { coordinator, log } = setup({ interval: 15 });
    let clock = T0;
    let tick: () => void = () => {};
    const cleared: unknown[] = [];
    const stop = startCalendarTimer({
      coordinator,
      users: async () => ["u1"],
      tickMs: 60_000,
      now: () => clock,
      setInterval: (fn) => {
        tick = fn;
        return "h";
      },
      clearInterval: (h) => void cleared.push(h),
    });
    const fire = async () => {
      tick();
      await new Promise((r) => setTimeout(r, 0));
    };
    await fire();
    expect(log).toHaveLength(2);
    clock = min(5);
    await fire();
    expect(log).toHaveLength(2);
    clock = min(15);
    await fire();
    expect(log).toHaveLength(4);
    stop();
    expect(cleared).toEqual(["h"]);
  });

  it("the app starts the timer on ready and stops it on close", async () => {
    const { loadConfig } = await import("@my-wife/config");
    const { createApp } = await import("../src");
    const { coordinator } = setup();
    let polls = 0;
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        calendar: {
          coordinator,
          now: () => T0,
          auto: { users: async () => (polls++, []), tickMs: 5 },
        },
      },
    );
    await app.ready();
    await new Promise((r) => setTimeout(r, 40));
    await app.close();
    const after = polls;
    expect(after).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(polls).toBe(after);
  });
});

describe("new routes need a user", () => {
  it("answer 401 without x-user-id", async () => {
    const { loadConfig } = await import("@my-wife/config");
    const { createApp } = await import("../src");
    const { coordinator } = setup();
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      {
        calendar: { coordinator, now: () => T0 },
      },
    );
    expect(
      (await app.inject({ method: "POST", url: "/sync/calendar/now", payload: {} })).statusCode,
    ).toBe(401);
    expect((await app.inject({ method: "GET", url: "/sync/calendar/status" })).statusCode).toBe(
      401,
    );
  });
});
