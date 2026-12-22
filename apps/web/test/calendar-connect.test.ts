import { describe, expect, it } from "vitest";
import {
  changeContent,
  changeInterval,
  compareAgain,
  connectAppleAndSync,
  connectGoogle,
  disconnectCalendar,
  loadCalendarConnect,
  noteOf,
  readScreenReturn,
  stampOf,
  syncCalendar,
  tableRows,
  toggleContent,
  type CalendarData,
} from "../lib/calendar-connect";
import { startGoogle } from "../lib/onboarding-connect";

/** 28 November 2026, 09:35 in Vietnam. */
const NOW = Date.parse("2026-11-28T02:35:00.000Z");
const SYNCED = "2026-11-28T02:01:00.000Z";

const ok = (data: unknown) => ({ ok: true, data });
const fail = (code: string) => ({ ok: false, error: { code, message: code } });

interface Call {
  method: string;
  url: string;
  body: unknown;
}
type Route = unknown;

function server(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const doFetch = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${url.split("?")[0]}`;
    if (!(key in routes)) return new Response("{}", { status: 404 });
    const route = routes[key] as { status?: number; body?: unknown } | null;
    const wrapped = typeof route?.status === "number";
    return new Response(JSON.stringify(wrapped ? route.body : route), {
      status: wrapped ? route.status : 200,
    });
  };
  const made = () => calls.map((c) => `${c.method} ${c.url.split("?")[0]}`);
  return { doFetch, calls, made };
}

const provider = (connected: boolean) => ({
  connected,
  lastSyncedAt: connected ? SYNCED : null,
  lastResult: connected ? "ok" : null,
  accountLabel: connected ? "demo@example.test" : null,
});
const status = (google = true, apple = false) => ({
  google: provider(google),
  apple: provider(apple),
  nextAutoSyncAt: google || apple ? "2026-11-28T02:16:00.000Z" : null,
});

const cell = (count: number, differs = false) => ({ count, differs });
const reconciled = (over: object = {}) => ({
  failed: false,
  week: { blocks: cell(12), routines: cell(21), reminders: null },
  missing: 0,
  extra: 0,
  different: 0,
  repaired: 0,
  remaining: 0,
  inSync: true,
  ...over,
});
const reconciliation = (providers: object = { google: reconciled() }) => ({
  at: SYNCED,
  week: { firstDay: "2026-11-23", lastDay: "2026-11-29" },
  web: { blocks: 12, routines: 21, reminders: null },
  providers,
  inSync: true,
});

const SETTINGS_VALUES = {
  "sync.calendar_auto_interval_minutes": 15,
  "sync.calendar_content": { blocks: true, routines: true, reminder_minutes: 0 },
  "calendar.time_zone": "Asia/Ho_Chi_Minh",
  "calendar.week_start_day": "monday",
};

const block = (type: "task" | "routine_block", n: number) => ({
  id: `row-${n}`,
  type,
  name: type,
  start: "09:00",
  end: "10:00",
  displayType: "work",
  repeatDays: ["sat"],
  locked: false,
  monitored: false,
  pendingChange: null,
  occurrence: {
    id: null,
    startsAt: "2026-11-28T02:00:00.000Z",
    endsAt: "2026-11-28T03:00:00.000Z",
    state: "upcoming",
    minutesLate: null,
    routine: null,
  },
});
const DAYS = {
  from: "2026-11-23",
  to: "2026-11-29",
  days: [
    {
      date: "2026-11-28",
      dayOff: false,
      outcome: "nothing_yet",
      blocks: [block("task", 1), block("routine_block", 2), block("routine_block", 3)],
    },
  ],
};

const reads = (over: Record<string, Route> = {}): Record<string, Route> => ({
  "GET /api/settings": ok({ values: SETTINGS_VALUES }),
  "GET /api/sync/calendar/status": ok(status()),
  "GET /api/sync/calendar/reconciliation": ok(reconciliation()),
  "GET /api/timetable-rows/days": ok(DAYS),
  ...over,
});

async function loaded(over: Record<string, Route> = {}): Promise<CalendarData> {
  const data = await loadCalendarConnect(NOW, server(reads(over)).doFetch);
  expect(data).not.toBeNull();
  return data!;
}

describe("loading", () => {
  it("reads settings, status and reconciliation", async () => {
    const data = await loaded();
    expect(data.settings.intervalMinutes).toBe(15);
    expect(data.status.google.connected).toBe(true);
    expect(data.reconciliation?.web.blocks).toBe(12);
    expect(data.days).toBeNull();
  });

  it("counts this week from the timetable while there is nothing to compare", async () => {
    const s = server(reads({ "GET /api/sync/calendar/reconciliation": ok(null) }));
    const data = await loadCalendarConnect(NOW, s.doFetch);
    expect(data?.reconciliation).toBeNull();
    expect(data?.days).toEqual({ blocks: 1, routines: 2 });
    expect(s.calls.find((c) => c.url.startsWith("/api/timetable-rows/days"))?.url).toBe(
      "/api/timetable-rows/days?from=2026-11-23&to=2026-11-29",
    );
  });

  it.each([
    "GET /api/settings",
    "GET /api/sync/calendar/status",
    "GET /api/sync/calendar/reconciliation",
  ])("is an error when %s fails", async (route) => {
    const s = server(reads({ [route]: { status: 502, body: fail("sync_failed") } }));
    expect(await loadCalendarConnect(NOW, s.doFetch)).toBeNull();
  });

  it("is an error when the counts cannot be read without a comparison", async () => {
    const s = server(
      reads({
        "GET /api/sync/calendar/reconciliation": ok(null),
        "GET /api/timetable-rows/days": { status: 500, body: fail("x") },
      }),
    );
    expect(await loadCalendarConnect(NOW, s.doFetch)).toBeNull();
  });
});

const texts = (data: CalendarData) =>
  tableRows(data).map((row) =>
    [row.web, row.google, row.apple].map((c) => [c.tone, c.key, c.count]),
  );

describe("reconciliation table", () => {
  const off = ["muted", "cell.off", undefined];
  const none = ["muted", "cell.not_connected", undefined];

  it("shows web counts, matches, not connected and off", async () => {
    expect(texts(await loaded())).toEqual([
      [["plain", "cell.events", 12], ["ok", "cell.matches", 12], none],
      [["plain", "cell.events", 21], ["ok", "cell.matches", 21], none],
      [off, off, off],
    ]);
  });

  it("marks a differing and an unreadable calendar", async () => {
    const data = await loaded({
      "GET /api/sync/calendar/status": ok(status(true, true)),
      "GET /api/sync/calendar/reconciliation": ok(
        reconciliation({
          google: reconciled({
            week: { blocks: cell(11, true), routines: cell(21), reminders: null },
          }),
          apple: reconciled({ failed: true, week: null }),
        }),
      ),
    });
    expect(texts(data)[0]).toEqual([
      ["plain", "cell.events", 12],
      ["warn", "cell.differs", 11],
      ["warn", "cell.failed", undefined],
    ]);
  });

  it("claims nothing for a connected calendar that was never compared", async () => {
    const data = await loaded({ "GET /api/sync/calendar/reconciliation": ok(null) });
    expect(texts(data)[0]).toEqual([
      ["plain", "cell.events", 1],
      ["muted", "cell.not_compared", undefined],
      none,
    ]);
  });

  it.each([
    [false, 0],
    [true, 1],
  ])("counts reminders on schedule blocks only (blocks on: %s)", async (blocksOn, count) => {
    const data = await loaded({
      "GET /api/settings": ok({
        values: {
          ...SETTINGS_VALUES,
          "sync.calendar_content": { blocks: blocksOn, routines: true, reminder_minutes: 10 },
        },
      }),
      "GET /api/sync/calendar/reconciliation": ok(null),
    });
    const [blocks, , reminders] = tableRows(data);
    expect(blocks!.web.key).toBe(blocksOn ? "cell.events" : "cell.off");
    expect(reminders!.web).toMatchObject({ key: "cell.events", count });
  });
});

describe("note", () => {
  const note = async (providers: object, justCompared = false) => {
    const data = await loaded({
      "GET /api/sync/calendar/status": ok(status(true, true)),
      "GET /api/sync/calendar/reconciliation": ok(reconciliation(providers)),
    });
    return noteOf(data, justCompared);
  };

  it("is hidden without a comparison or a connection", async () => {
    const never = await loaded({ "GET /api/sync/calendar/reconciliation": ok(null) });
    expect(noteOf(never, false)).toBeNull();
    const disconnected = await loaded({
      "GET /api/sync/calendar/status": ok(status(false, false)),
    });
    expect(noteOf(disconnected, false)).toBeNull();
  });

  it("reads as matching, then as just compared", async () => {
    expect(await note({ google: reconciled() })).toEqual({
      tone: "ok",
      at: SYNCED,
      parts: [{ key: "note.at" }],
    });
    expect((await note({ google: reconciled() }, true))?.parts).toEqual([{ key: "note.now" }]);
  });

  it("stays green and states the total repaired", async () => {
    expect(
      await note({ google: reconciled({ repaired: 2 }), apple: reconciled({ repaired: 3 }) }),
    ).toMatchObject({ tone: "ok", parts: [{ key: "note.repaired", count: 5 }] });
  });

  it("turns amber for what remains and for a calendar that cannot be read", async () => {
    expect(await note({ google: reconciled({ remaining: 4, inSync: false }) }, true)).toMatchObject(
      { tone: "warn", parts: [{ key: "note.remaining", count: 4 }] },
    );
    expect(
      await note({
        google: reconciled({ remaining: 1, inSync: false }),
        apple: reconciled({ failed: true, week: null, inSync: false }),
      }),
    ).toMatchObject({
      tone: "warn",
      parts: [
        { key: "note.failed", providers: ["apple"] },
        { key: "note.remaining", count: 1 },
      ],
    });
  });
});

describe("times", () => {
  it("names today, yesterday, tomorrow and other dates in the user's zone", () => {
    const zone = "Asia/Ho_Chi_Minh";
    expect(stampOf(SYNCED, NOW, zone)).toEqual({ day: "today", time: "09:01", date: "28/11" });
    expect(stampOf("2026-11-27T02:00:00.000Z", NOW, zone).day).toBe("yesterday");
    expect(stampOf("2026-11-28T17:05:00.000Z", NOW, zone)).toEqual({
      day: "tomorrow",
      time: "00:05",
      date: "29/11",
    });
    expect(stampOf("2026-11-20T02:00:00.000Z", NOW, zone).day).toBe("date");
  });
});

const savedSetting = (key: string) => ok({ key, direction: "tightening", effectiveFrom: SYNCED });

describe("actions", () => {
  const synced = (results: { provider: string; ok: boolean }[]) =>
    ok({ results: results.map((r) => ({ ...r, at: SYNCED })) });

  it("saves the interval", async () => {
    const s = server({
      "PUT /api/settings": savedSetting("sync.calendar_auto_interval_minutes"),
    });
    expect(await changeInterval(30, s.doFetch)).toBe(true);
    expect(s.calls[0]?.body).toEqual({ key: "sync.calendar_auto_interval_minutes", value: 30 });
  });

  it("switches reminders on with the registry default and off with zero", () => {
    const content = { blocks: true, routines: false, reminder_minutes: 0 };
    expect(toggleContent(content, "reminders")).toEqual({ ...content, reminder_minutes: 10 });
    expect(toggleContent({ ...content, reminder_minutes: 25 }, "reminders").reminder_minutes).toBe(
      0,
    );
    expect(toggleContent({ ...content, reminder_minutes: 25 }, "routines")).toEqual({
      blocks: true,
      routines: true,
      reminder_minutes: 25,
    });
  });

  const content = { blocks: false, routines: true, reminder_minutes: 0 };
  const saved = savedSetting("sync.calendar_content");

  it("syncs every calendar once after a content change", async () => {
    const s = server({
      "PUT /api/settings": saved,
      "POST /api/sync/calendar/now": synced([
        { provider: "google", ok: true },
        { provider: "apple", ok: false },
      ]),
    });
    const result = await changeContent(content, true, s.doFetch);
    expect(s.made()).toEqual(["PUT /api/settings", "POST /api/sync/calendar/now"]);
    expect(s.calls[1]?.body).toEqual({});
    expect(result).toEqual({ saved: true, synced: true, failed: ["apple"] });
  });

  it("does not sync when nothing is connected or the save is refused", async () => {
    const none = server({ "PUT /api/settings": saved });
    expect(await changeContent(content, false, none.doFetch)).toEqual({
      saved: true,
      synced: true,
      failed: [],
    });
    expect(none.calls).toHaveLength(1);
    const refused = server({ "PUT /api/settings": { status: 400, body: fail("x") } });
    expect((await changeContent(content, true, refused.doFetch)).saved).toBe(false);
    expect(refused.calls).toHaveLength(1);
  });

  it("syncs one calendar now and reads a failed result as failed", async () => {
    const s = server({
      "POST /api/sync/calendar/now": synced([{ provider: "google", ok: false }]),
    });
    expect(await syncCalendar("google", s.doFetch)).toBe(false);
    expect(s.calls[0]?.body).toEqual({ provider: "google" });
    const good = server({
      "POST /api/sync/calendar/now": synced([{ provider: "google", ok: true }]),
    });
    expect(await syncCalendar("google", good.doFetch)).toBe(true);
    const refused = server({
      "POST /api/sync/calendar/now": { status: 409, body: fail("provider_not_chosen") },
    });
    expect(await syncCalendar("google", refused.doFetch)).toBe(false);
  });

  it("disconnects one calendar", async () => {
    const s = server({
      "DELETE /api/sync/calendar/connections/apple": ok({ disconnected: true }),
    });
    expect(await disconnectCalendar("apple", s.doFetch)).toBe(true);
    expect(await disconnectCalendar("google", s.doFetch)).toBe(false);
  });

  it("compares again and tells nothing to compare from a failure", async () => {
    const empty = server({ "POST /api/sync/calendar/compare": ok(null) });
    expect(await compareAgain(empty.doFetch)).toEqual({ ok: true, reconciliation: null });
    const refused = server({
      "POST /api/sync/calendar/compare": { status: 502, body: fail("sync_failed") },
    });
    expect(await compareAgain(refused.doFetch)).toEqual({ ok: false });
  });

  const consented = ok({
    consent: { kind: "google_sync", textVersion: 1, grantedAt: SYNCED, revokedAt: null },
  });

  it("starts Google with a return to this screen and prefixes refusals", async () => {
    const s = server({
      "POST /api/consents": consented,
      "POST /api/sync/link/start": { status: 403, body: fail("consent_required") },
    });
    expect(await connectGoogle(s.doFetch)).toEqual({
      ok: false,
      errorKey: "onboarding.connect.error.calendar.consent_required",
    });
    expect(s.calls[0]?.body).toMatchObject({ kind: "google_sync" });
    expect(s.calls[1]?.body).toEqual({ target: "calendar", returnTo: "calendar" });
  });

  it("leaves the start of first-time setup unchanged", async () => {
    const s = server({
      "POST /api/consents": consented,
      "POST /api/sync/link/start": { status: 403, body: fail("consent_required") },
    });
    expect(await startGoogle(s.doFetch)).toEqual({ ok: false, errorKey: "onboarding.error.save" });
    expect(s.calls[1]?.body).toEqual({ target: "calendar" });
  });

  it("syncs Apple after it is connected, and not after a refusal", async () => {
    const s = server({
      "POST /api/consents": consented,
      "POST /api/sync/link/apple": ok({ connected: true }),
      "POST /api/sync/calendar/now": synced([{ provider: "apple", ok: true }]),
    });
    expect(await connectAppleAndSync("a@example.test", "pw", s.doFetch)).toEqual({
      ok: true,
      synced: true,
    });
    expect(s.calls.at(-1)?.body).toEqual({ provider: "apple" });
    const refused = server({
      "POST /api/consents": consented,
      "POST /api/sync/link/apple": { status: 422, body: fail("invalid_credentials") },
    });
    expect(await connectAppleAndSync("a@example.test", "pw", refused.doFetch)).toEqual({
      ok: false,
      errorKey: "onboarding.connect.error.calendar.invalid_credentials",
    });
    expect(refused.made()).not.toContain("POST /api/sync/calendar/now");
  });

  it("reads the Google return query", () => {
    expect(readScreenReturn("?calendar=google&result=connected")).toEqual({
      connected: true,
      errorKey: null,
    });
    expect(readScreenReturn("?calendar=google&result=failed&reason=access_denied")).toEqual({
      connected: false,
      errorKey: "onboarding.connect.error.calendar.access_denied",
    });
    expect(readScreenReturn("")).toBeNull();
  });
});
