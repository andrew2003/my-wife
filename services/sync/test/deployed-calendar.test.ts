/** The calendar as the deployed service wires it (MW-573, #1380), over fake HTTP peers. */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  createApp,
  createDeployedCalendar,
  InMemoryAppleCredentialStore,
  InMemoryCalendarStateStore,
  InMemoryChosenProviders,
  InMemoryEventMap,
  InMemoryLinkStore,
  startCalendarTimer,
  type GoogleOAuthClient,
} from "../src/index";
import { encryptToken } from "../src/auth/token-crypto";

const KEY = "k".repeat(32);
const T0 = new Date("2026-12-22T00:00:00.000Z"); // Tuesday; the local week starts 12-21
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const WEDNESDAY = "2026-12-23";

type Block = {
  id: string;
  type: "task" | "routine_block";
  name: string;
  date: string;
  hour: number;
};

const dayBlock = (b: Block) => {
  const startsAt = `${b.date}T${String(b.hour).padStart(2, "0")}:00:00.000Z`;
  const endsAt = `${b.date}T${String(b.hour + 1).padStart(2, "0")}:00:00.000Z`;
  return {
    id: `row-${b.id}`,
    start: "09:00",
    end: "10:00",
    name: b.name,
    type: b.type,
    displayType: b.type === "task" ? "work" : "routine",
    monitored: false,
    repeatDays: ["wednesday"],
    locked: true,
    pendingChange: null,
    occurrence: { id: b.id, state: "upcoming", startsAt, endsAt, minutesLate: null, routine: null },
  };
};

const google: GoogleOAuthClient = {
  buildAuthorizationUrl: () => "https://accounts.example.test/auth",
  exchangeCode: async () => ({ refreshToken: "r", accessToken: "a" }),
  testWrite: async () => {},
  refreshAccessToken: async () => ({ accessToken: "access-token" }),
  revoke: async () => {},
};

/** Everything that survives a restart, and the fake services and providers around it. */
function world() {
  const settings: Record<string, unknown> = {
    "calendar.time_zone": "Asia/Ho_Chi_Minh",
    "calendar.week_start_day": "monday",
  };
  const blocks: Block[] = [
    { id: "task-1", type: "task", name: "Write", date: WEDNESDAY, hour: 2 },
    { id: "run:2026-12-23", type: "routine_block", name: "Run", date: WEDNESDAY, hour: 5 },
  ];
  const googleEvents = new Map<string, { summary: string; reminders: unknown }>();
  const appleEvents = new Map<string, string>();
  const calls: string[] = [];
  const published: unknown[] = [];
  const settingsReads = { count: 0 };
  const down = { identity: false, schedule: false, consent: false };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url.hostname === "identity") {
      if (down.identity) return json({}, 503);
      if (url.pathname === "/internal/users") {
        expect(headers["x-internal-service"]).toBe("sync");
        return json({ ok: true, data: { userIds: ["u1", "u2"] } });
      }
      if (url.pathname.startsWith("/consents/")) {
        return down.consent ? json({}, 503) : json({ ok: true, data: { granted: true } });
      }
      settingsReads.count += 1;
      return json({ ok: true, data: { values: headers["x-user-id"] === "u1" ? settings : {} } });
    }
    if (url.hostname === "schedule") {
      if (down.schedule) return json({}, 503);
      const from = url.searchParams.get("from")!;
      const to = url.searchParams.get("to")!;
      const days = [];
      for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) {
        const date = new Date(t).toISOString().slice(0, 10);
        days.push({
          date,
          dayOff: false,
          outcome: "nothing_yet",
          blocks: blocks.filter((b) => b.date === date).map(dayBlock),
        });
      }
      return json({ ok: true, data: { from, to, days } });
    }
    if (url.hostname === "notify") {
      published.push(JSON.parse(init.body as string));
      return json({ ok: true, data: {} });
    }
    calls.push(`${method} ${url.hostname}${url.pathname}`);
    if (url.hostname === "www.googleapis.com") {
      expect(headers.Authorization).toBe("Bearer access-token");
      const id = url.pathname.split("/events/")[1];
      if (method === "GET") {
        return json({
          items: [...googleEvents].map(([key, e]) => ({ id: key, ...e })),
        });
      }
      if (method === "DELETE") googleEvents.delete(id!);
      else {
        const body = JSON.parse(init.body as string) as { id: string; summary: string };
        if (method === "POST" && googleEvents.has(body.id)) return json({}, 409);
        googleEvents.set(body.id, body as never);
      }
      return json({});
    }
    if (method === "REPORT") {
      const body = [...appleEvents.values()]
        .map((ics) => `<c:calendar-data>${ics}</c:calendar-data>`)
        .join("");
      return new Response(body, { status: 207 });
    }
    if (method === "PUT") appleEvents.set(url.pathname, init.body as string);
    if (method === "DELETE") appleEvents.delete(url.pathname);
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  /** CalDAV discovery for connecting Apple; everything else goes to the fake above. */
  const iCloud = async (url: string, init: { method?: string; body?: string }) => {
    if (init.method !== "PROPFIND") return fetchFn(url, init as RequestInit);
    const name = init.body!.includes("calendar-home-set")
      ? "calendar-home-set"
      : "current-user-principal";
    return new Response(
      `<${name}><href>https://p1-caldav.icloud.com/1/calendars/</href></${name}>`,
      {
        status: 207,
      },
    );
  };

  const links = new InMemoryLinkStore();
  const apple = new InMemoryAppleCredentialStore(KEY);
  const chosenStore = new InMemoryChosenProviders();
  const stateStore = new InMemoryCalendarStateStore();
  const maps = { google: new InMemoryEventMap(), apple: new InMemoryEventMap() };

  const connectGoogle = async () => {
    await links.put({
      userId: "u1",
      target: "calendar",
      state: "ready",
      pendingState: null,
      refreshTokenEnc: encryptToken("refresh-token", KEY),
      lastSyncedAt: null,
      maskTitles: false,
      calendarId: "cal-1",
    });
  };
  const connect = async () => {
    await connectGoogle();
    await apple.save("u1", {
      appleId: "who@example.test",
      appPassword: "abcd-efgh-ijkl-mnop",
      calendarUrl: "https://p1-caldav.icloud.com/1/calendars/my-wife/",
    });
    await chosenStore.add("u1", "google");
    await chosenStore.add("u1", "apple");
  };

  /** One service process over the stores. */
  const start = () => {
    const calendar = createDeployedCalendar({
      identityUrl: "http://identity",
      scheduleUrl: "http://schedule",
      notifyUrl: "http://notify",
      links,
      apple,
      chosenStore,
      stateStore,
      eventMap: (p) => maps[p],
      google,
      encryptionKey: KEY,
      language: "en",
      fetch: fetchFn,
    });
    return calendar;
  };
  const titles = () => [...googleEvents.values()].map((e) => e.summary).sort();
  return {
    settings,
    blocks,
    googleEvents,
    appleEvents,
    calls,
    published,
    down,
    settingsReads,
    stateStore,
    maps,
    links,
    chosenStore,
    connect,
    connectGoogle,
    apple,
    iCloud,
    start,
    titles,
  };
}

const writes = (calls: string[]) => calls.filter((c) => /^(POST|PUT|DELETE) /.test(c));

describe("deployed calendar", () => {
  it("serves the calendar routes and pushes the schedule to Google and Apple", async () => {
    const w = world();
    await w.connect();
    const { coordinator } = w.start();
    const app = createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "silent" }), {
      calendar: { coordinator, now: () => T0 },
    });
    const headers = { "x-user-id": "u1" };
    const res = await app.inject({ method: "POST", url: "/sync/calendar/now", headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.results).toEqual([
      { provider: "google", ok: true, at: T0.toISOString() },
      { provider: "apple", ok: true, at: T0.toISOString() },
    ]);
    expect(w.titles()).toEqual(["Run", "Write"]);
    expect(w.appleEvents.size).toBe(2);
    expect(w.calls).toContain("POST www.googleapis.com/calendar/v3/calendars/cal-1/events");
    const table = await app.inject({ url: "/sync/calendar/reconciliation", headers });
    expect(table.json().data).toMatchObject({ inSync: true, web: { blocks: 1, routines: 1 } });
    await app.close();
  });

  it("applies the stored content setting and horizon", async () => {
    const w = world();
    await w.connect();
    w.settings["sync.calendar_content"] = { blocks: true, routines: false, reminder_minutes: 25 };
    w.settings["sync.calendar_horizon_weeks"] = 1;
    w.blocks.push({ id: "task-far", type: "task", name: "Far", date: "2027-01-06", hour: 2 });
    await w.start().coordinator.syncNow("u1", "google", T0);
    expect(w.titles()).toEqual(["Write"]);
    expect([...w.googleEvents.values()][0]!.reminders).toEqual({
      useDefault: false,
      overrides: [{ method: "popup", minutes: 25 }],
    });
  });

  it("asks the schedule for no more days at once than it serves", async () => {
    const w = world();
    await w.connect();
    w.settings["schedule.days_range_max_days"] = 3;
    w.blocks.push({ id: "task-later", type: "task", name: "Later", date: "2027-01-08", hour: 2 });
    await w.start().coordinator.syncNow("u1", "google", T0);
    expect(w.titles()).toEqual(["Later", "Run", "Write"]);
  });

  it("syncs a user with no chosen calendar never", async () => {
    const w = world();
    const { coordinator, users } = w.start();
    await coordinator.runDue(await users(), T0);
    await coordinator.runChanged(await users(), at(60));
    expect(w.calls).toEqual([]);
    expect(w.published).toEqual([]);
  });

  it("follows the stored interval on the timer", async () => {
    const w = world();
    await w.connect();
    w.settings["sync.calendar_auto_interval_minutes"] = 60;
    const { coordinator } = w.start();
    await coordinator.runDue(["u1"], T0);
    w.calls.length = 0;
    await coordinator.runDue(["u1"], at(59 * 60));
    expect(w.calls).toEqual([]);
    await coordinator.runDue(["u1"], at(60 * 60));
    expect(w.calls.length).toBeGreaterThan(0);
  });

  it("syncs a schedule change after the debounce has been quiet", async () => {
    const w = world();
    await w.connect();
    w.settings["sync.debounce_seconds"] = 45;
    const { coordinator } = w.start();
    await coordinator.runDue(["u1"], T0);
    w.calls.length = 0;

    await coordinator.runChanged(["u1"], at(10));
    expect(writes(w.calls)).toEqual([]);
    w.blocks[0]!.hour = 3;
    await coordinator.runChanged(["u1"], at(20));
    w.blocks[0]!.name = "Write more";
    await coordinator.runChanged(["u1"], at(50)); // changed again: the quiet time starts over
    await coordinator.runChanged(["u1"], at(90));
    expect(writes(w.calls)).toEqual([]);
    await coordinator.runChanged(["u1"], at(95));
    expect(w.titles()).toEqual(["Run", "Write more"]);
    // The same event was moved, not added again.
    expect(w.googleEvents.size).toBe(2);
    w.calls.length = 0;
    await coordinator.runChanged(["u1"], at(200));
    expect(writes(w.calls)).toEqual([]);
  });

  it("runs both from the service timer", async () => {
    const w = world();
    await w.connect();
    const calendar = w.start();
    let now = T0;
    let tick = () => {};
    const stop = startCalendarTimer({
      ...calendar,
      tickMs: 1,
      now: () => now,
      setInterval: (fn) => void (tick = fn),
      clearInterval: () => {},
    });
    const run = async (seconds: number) => {
      now = at(seconds);
      tick();
      await new Promise((r) => setTimeout(r, 30));
    };
    await run(0);
    w.blocks.splice(1, 1);
    await run(10);
    await run(41);
    expect(w.titles()).toEqual(["Write"]);
    stop();
  });

  it("keeps the results, the event ids and the interval across a restart", async () => {
    const w = world();
    await w.connect();
    await w.start().coordinator.syncNow("u1", undefined, T0);
    w.calls.length = 0;

    const { coordinator } = w.start();
    expect((await coordinator.connectionStatus("u1")).google).toMatchObject({
      lastSyncedAt: T0.toISOString(),
      lastResult: "ok",
    });
    expect(await coordinator.view("u1")).toMatchObject({ inSync: true });
    expect(await coordinator.nextAutoSyncAt("u1")).toBe(at(15 * 60).toISOString());
    await coordinator.runDue(["u1"], at(60));
    expect(w.calls).toEqual([]);

    // A change made while the service was down is still noticed, and removes the right event.
    w.blocks.splice(1, 1);
    await coordinator.runChanged(["u1"], at(70));
    await coordinator.runChanged(["u1"], at(101));
    expect(w.titles()).toEqual(["Write"]);
    expect(w.appleEvents.size).toBe(1);
  });

  it.each(["identity", "schedule"] as const)(
    "changes nothing while %s cannot be read, and goes on with other users",
    async (service) => {
      const w = world();
      await w.connect();
      const { coordinator } = w.start();
      await coordinator.runDue(["u1"], T0);
      w.calls.length = 0;
      w.down[service] = true;
      await coordinator.runDue(["u1", "u2"], at(3600));
      await coordinator.runChanged(["u1", "u2"], at(3700));
      expect(writes(w.calls)).toEqual([]);
      expect(w.titles()).toEqual(["Run", "Write"]);
    },
  );

  it("keeps the Google token while the consent cannot be read", async () => {
    const w = world();
    await w.connect();
    w.down.consent = true;
    const results = await w.start().coordinator.syncNow("u1", "google", T0);
    expect(results[0]).toMatchObject({ ok: false });
    expect(await w.links.get("u1", "calendar")).toMatchObject({ state: "ready" });
  });

  it("writes nothing when the schedule answers empty after a restart, until Sync now", async () => {
    const w = world();
    await w.connect();
    await w.start().coordinator.syncNow("u1", undefined, T0);
    const kept = w.blocks.splice(0);
    w.calls.length = 0;
    w.published.length = 0;

    const { coordinator } = w.start();
    await coordinator.runDue(["u1"], at(3600));
    await coordinator.runChanged(["u1"], at(3610));
    await coordinator.runChanged(["u1"], at(3700));
    await coordinator.runDue(["u1"], at(7200));
    expect(writes(w.calls)).toEqual([]);
    expect(w.titles()).toEqual(["Run", "Write"]);
    expect(w.appleEvents.size).toBe(2);
    const status = await coordinator.connectionStatus("u1");
    expect(status.google.lastResult).toBe("failed");
    expect(status.apple.lastResult).toBe("failed");
    expect(await coordinator.openActionItems("u1")).toHaveLength(2);
    expect(w.published.length).toBeGreaterThan(0);

    // Sync now for one provider clears that one only; the other stays protected.
    await coordinator.syncNow("u1", "google", at(7300));
    expect(w.titles()).toEqual([]);
    await w.start().coordinator.runDue(["u1"], at(10_900));
    expect(w.appleEvents.size).toBe(2);

    // The timetable is back: it is mirrored again without anyone asking.
    w.blocks.push(...kept);
    const later = w.start().coordinator;
    await later.runChanged(["u1"], at(11_000));
    await later.runChanged(["u1"], at(11_040));
    expect(w.titles()).toEqual(["Run", "Write"]);
    expect((await later.connectionStatus("u1")).apple.lastResult).toBe("ok");
  });

  it("keeps the calendars when the web syncs after a toggle and the schedule answers empty", async () => {
    const w = world();
    await w.connect();
    const { coordinator } = w.start();
    await coordinator.syncNow("u1", undefined, T0);
    w.blocks.splice(0);
    w.calls.length = 0;
    const app = createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "silent" }), {
      calendar: { coordinator, now: () => at(60) },
    });
    // The web names no provider after a switch of the content; "Sync now" on a card names one.
    const res = await app.inject({
      method: "POST",
      url: "/sync/calendar/now",
      headers: { "x-user-id": "u1" },
      payload: {},
    });
    expect(res.json().data.results).toEqual([
      { provider: "google", ok: false, at: at(60).toISOString() },
      { provider: "apple", ok: false, at: at(60).toISOString() },
    ]);
    expect(writes(w.calls)).toEqual([]);
    expect(w.titles()).toEqual(["Run", "Write"]);
    expect(w.appleEvents.size).toBe(2);
    await app.close();
  });

  it.each(["google", "apple"] as const)(
    "does not clear a reconnected %s calendar on its first sync when the schedule is empty",
    async (provider) => {
      const w = world();
      await w.connect();
      await w.start().coordinator.syncNow("u1", undefined, T0);
      const headers = { "x-user-id": "u1" };
      let now = at(60);
      const serve = (coordinator: ReturnType<typeof w.start>["coordinator"]) =>
        createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "silent" }), {
          calendar: { coordinator, now: () => now },
          chosenProviders: w.chosenStore,
          syncAuth: { google, store: w.links, hasConsent: async () => true, now: () => now },
          appleSetup: { credentials: w.apple, hasConsent: async () => true, fetch: w.iCloud },
        });
      let app = serve(w.start().coordinator);
      const post = async (url: string, payload: object) =>
        (await app.inject({ method: "POST", url, headers, payload })).json();
      const sync = async () => (await post("/sync/calendar/now", { provider })).data.results;
      const held = () => (provider === "google" ? w.googleEvents.size : w.appleEvents.size);

      await app.inject({
        method: "DELETE",
        url: `/sync/calendar/connections/${provider}`,
        headers,
      });
      if (provider === "google") {
        const started = await post("/sync/link/start", { target: "calendar" });
        expect(started.ok).toBe(true);
        const state = (await w.links.get("u1", "calendar"))!.pendingState;
        await post("/sync/link/callback", { target: "calendar", code: "c", state });
      } else {
        const res = await post("/sync/link/apple", {
          appleId: "who@example.test",
          appPassword: "abcd-efgh-ijkl-mnop",
        });
        expect(res.ok).toBe(true);
      }
      w.blocks.splice(0);
      const kept = held();
      expect(kept).toBeGreaterThan(0);
      w.calls.length = 0;

      // A restart and the timer in between do not use up the protection.
      await app.close();
      const { coordinator } = w.start();
      await coordinator.runDue(["u1"], at(3600));
      app = serve(coordinator);
      now = at(3610);
      expect(await sync()).toEqual([{ provider, ok: false, at: now.toISOString() }]);
      expect(held()).toBe(kept);

      // The user has seen the failure: "Sync now" clears the calendar.
      now = at(3700);
      expect(await sync()).toEqual([{ provider, ok: true, at: now.toISOString() }]);
      expect(held()).toBeLessThan(kept);
      await app.close();
    },
  );

  it("skips a listed provider that was never connected instead of failing it", async () => {
    const w = world();
    w.settings["sync.calendar_providers"] = ["google", "apple"];
    await w.connectGoogle();
    const { coordinator } = w.start();
    const results = await coordinator.syncNow("u1", undefined, T0);
    expect(results).toEqual([{ provider: "google", ok: true, at: T0.toISOString() }]);
    expect(w.appleEvents.size).toBe(0);
    expect((await coordinator.connectionStatus("u1")).apple.lastResult).toBeNull();
    expect((await coordinator.view("u1"))!.providers.apple).toBeUndefined();
    expect((await coordinator.openActionItems("u1")).map((i) => i.ref)).toEqual(["calendar:apple"]);
  });

  it("drops the table row of a provider whose connection is gone", async () => {
    const w = world();
    await w.connect();
    const { coordinator } = w.start();
    await coordinator.syncNow("u1", undefined, T0);
    await w.apple.delete("u1");
    await coordinator.syncNow("u1", undefined, at(60));
    expect((await coordinator.view("u1"))!.providers.apple).toBeUndefined();
  });

  it("clears the calendar by itself when the user switches all content off", async () => {
    const w = world();
    await w.connect();
    const { coordinator } = w.start();
    await coordinator.runDue(["u1"], T0);
    w.settings["sync.calendar_content"] = { blocks: false, routines: false, reminder_minutes: 0 };
    await coordinator.runDue(["u1"], at(3600));
    expect(w.titles()).toEqual([]);
    expect(w.appleEvents.size).toBe(0);
  });

  it("stores no block title in the state or the event map", async () => {
    const w = world();
    await w.connect();
    await w.start().coordinator.syncNow("u1", undefined, T0);
    await w.start().coordinator.compare("u1", at(60));
    const stored = JSON.stringify([
      await w.stateStore.load("u1"),
      await w.maps.google.list("u1"),
      await w.maps.apple.list("u1"),
    ]);
    expect(stored).not.toContain("Write");
  });

  it("does not read the settings once per block", async () => {
    const reads = async (extra: number) => {
      const w = world();
      await w.connect();
      for (let i = 0; i < extra; i++) {
        w.blocks.push({ id: `t${i}`, type: "task", name: `T${i}`, date: WEDNESDAY, hour: 7 });
      }
      await w.start().coordinator.syncNow("u1", undefined, T0);
      return w.settingsReads.count;
    };
    expect(await reads(10)).toBe(await reads(0));
  });
});
