import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { userWeekOf } from "../src/user-week";
import { createUserSettingsReaders } from "../src/user-settings";
import { config, detected, sentFor } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const WEEK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
const HCM = "Asia/Ho_Chi_Minh";
const NY = "America/New_York";

/**
 * Stands for identity after a zone change on Wednesday 2026-12-02: the new zone is stored at
 * once and `switchesAt` is the close the running week (from 2026-11-30) had in the old zone.
 */
const changes = {
  west: { fromZone: HCM, toZone: NY, switchesAt: "2026-12-06T17:00:00.000Z" },
  east: { fromZone: NY, toZone: HCM, switchesAt: "2026-12-07T05:00:00.000Z" },
};
type Change = (typeof changes)[keyof typeof changes] & {
  earlier?: { fromZone: string; switchesAt: string }[];
};

const identity = (change: Change | null, switchStatus = 200) =>
  (async (url: string) =>
    url.endsWith("/settings/time-zone-switch")
      ? Response.json({ ok: true, data: { switch: change } }, { status: switchStatus })
      : Response.json({
          ok: true,
          data: { values: { "calendar.time_zone": change?.toZone ?? HCM } },
        })) as typeof fetch;

const readers = (change: Change | null, switchStatus?: number) =>
  createUserSettingsReaders({
    identityUrl: () => "http://identity",
    fetchFn: identity(change, switchStatus),
  });

async function setup(change: Change, deps: Parameters<typeof createApp>[1] = {}) {
  const clock = { now: new Date("2026-12-02T12:00:00.000Z") };
  const app = await createApp(config, {
    now: () => clock.now,
    readWeekCalendar: readers(change).readWeekCalendar,
    ...deps,
  });
  const headers = { "x-user-id": USER };
  const open = async (signal: string, occurredAt: string) => {
    clock.now = new Date(occurredAt);
    const payload = detected(USER, signal, 0);
    const event: EventEnvelope = {
      ...payload,
      occurredAt,
      payload: { ...(payload.payload as EventPayload<"fault.detected">), occurredAt },
    } as EventEnvelope;
    await app.inject({ method: "POST", url: "/events/fault-detected", payload: event });
    await app.inject({ method: "POST", url: "/events/urgent-sent", payload: sentFor(event) });
    const list = (await app.inject({ url: "/faults?limit=100", headers })).json();
    return list.data.faults.find((f: { occurredAt: string }) => f.occurredAt === occurredAt);
  };
  return { app, clock, headers, open };
}

const weekClosed = (firstDay: string): EventEnvelope =>
  ({
    id: `evt-week-${firstDay}`,
    type: "week.closed",
    userId: USER,
    occurredAt: "2026-12-07T00:00:00.000Z",
    schemaVersion: 1,
    payload: {
      weekId: WEEK_ID,
      firstDay,
      weekIndexInCycle: 1,
    } satisfies EventPayload<"week.closed">,
  }) as EventEnvelope;

describe("a fault opened after a mid-week time zone change", () => {
  it.each([
    // The running week keeps its original closing instant.
    ["west", "2026-12-03T10:00:00.000Z", "2026-12-06T17:00:00.000Z"],
    ["east", "2026-12-03T10:00:00.000Z", "2026-12-07T05:00:00.000Z"],
    // Already Monday in the new zone, but the running week has not closed: the minimum time to
    // answer (12 hours) applies, as for any fault near the close.
    ["east", "2026-12-06T20:00:00.000Z", "2026-12-07T08:00:00.000Z"],
    // Still Sunday in the new zone, but the running week has closed: the next week.
    ["west", "2026-12-06T20:00:00.000Z", "2026-12-14T05:00:00.000Z"],
    ["east", "2026-12-07T06:00:00.000Z", "2026-12-13T17:00:00.000Z"],
    // Two weeks later, only the new zone counts.
    ["west", "2026-12-15T10:00:00.000Z", "2026-12-21T05:00:00.000Z"],
  ] as const)("%s change, fault at %s: deadline %s", async (name, occurredAt, deadline) => {
    const { app, open } = await setup(changes[name]);
    expect((await open("s1", occurredAt)).faultDeadline).toBe(deadline);
    await app.close();
  });
});

describe("the week close after a mid-week time zone change", () => {
  it.each([
    ["west", "2026-11-30", "2026-12-06T17:00:00.000Z"],
    ["east", "2026-11-30", "2026-12-07T05:00:00.000Z"],
    // The next week closes at the end of its last day in the new zone.
    ["west", "2026-12-07", "2026-12-14T05:00:00.000Z"],
    ["east", "2026-12-07", "2026-12-13T17:00:00.000Z"],
  ] as const)("%s change, week %s waits until %s", async (name, firstDay, end) => {
    const { app, clock } = await setup(changes[name]);
    for (const url of ["/events/week-closed", "/events/week-closed-reward"]) {
      clock.now = new Date(Date.parse(end) - 1);
      const early = await app.inject({ method: "POST", url, payload: weekClosed(firstDay) });
      expect(early.json().data.waiting).toBe(true);
      clock.now = new Date(end);
      const done = await app.inject({ method: "POST", url, payload: weekClosed(firstDay) });
      expect(done.json().data.waiting).toBe(false);
    }
    await app.close();
  });

  it.each([
    // [change, fault time, week it is counted in]
    ["west", "2026-12-06T16:59:59.999Z", "2026-11-30"],
    ["west", "2026-12-06T17:00:00.000Z", "2026-12-07"],
    ["east", "2026-12-07T04:59:59.999Z", "2026-11-30"],
    ["east", "2026-12-07T05:00:00.000Z", "2026-12-07"],
  ] as const)("%s change: a fault at %s belongs to week %s", async (name, occurredAt, week) => {
    const { app, open, headers } = await setup(changes[name]);
    await open("s1", occurredAt);
    for (const firstDay of ["2026-11-30", "2026-12-07"]) {
      const res = await app.inject({ url: `/faults?week=${firstDay}`, headers });
      expect(res.json().data.faults).toHaveLength(firstDay === week ? 1 : 0);
    }
    const summary = (await app.inject({ url: "/faults/summary", headers })).json();
    expect(summary.data.weekFirstDay).toBe(week);
    await app.close();
  });
});

describe("the penalty of a zone-change week", () => {
  // Faults on both sides of the close the running week keeps; `camera_off` weighs the same.
  it.each([
    ["west", "2026-12-06T16:00:00.000Z", "2026-12-06T18:00:00.000Z"],
    ["east", "2026-12-07T04:00:00.000Z", "2026-12-07T06:00:00.000Z"],
  ] as const)("%s change: only the fault before the close is charged", async (name, in_, out) => {
    const { app, clock, open } = await setup(changes[name], {
      readWeeklyPenaltySettings: async () => ({
        thresholds: [
          { points: 1, amountVnd: 50_000 },
          { points: 1000, amountVnd: 90_000 },
        ],
        weeklyCapVnd: 500_000,
      }),
    });
    const first = await open("s1", in_);
    await open("s2", out);
    clock.now = new Date("2026-12-09T00:00:00.000Z");
    await app.runFaultJob!(clock.now);
    const res = await app.inject({
      method: "POST",
      url: "/events/week-closed",
      payload: weekClosed("2026-11-30"),
    });
    const scored = (await app.inject({ url: "/faults", headers: { "x-user-id": USER } }))
      .json()
      .data.faults.find((f: { id: string }) => f.id === first.id);
    expect(scored.points).toBeGreaterThan(0);
    expect(res.json().data).toMatchObject({
      waiting: false,
      points: scored.points,
      issuedVnd: 50_000,
    });
    await app.close();
  });
});

describe("a week in a zone where daylight saving skips midnight", () => {
  it.each([
    [
      "America/Havana",
      "2026-03-04T12:00:00.000Z",
      "2026-03-01",
      "2026-03-01T05:00:00.000Z",
      "2026-03-08T04:00:00.000Z",
    ],
    [
      "America/Santiago",
      "2026-09-02T12:00:00.000Z",
      "2026-08-30",
      "2026-08-30T04:00:00.000Z",
      "2026-09-06T03:00:00.000Z",
    ],
  ])("%s at %s starts on Sunday %s", (timeZone, at, firstDay, from, to) => {
    const week = userWeekOf(new Date(at), { timeZone, weekStartDay: "sunday" });
    expect([week.firstDay, week.from.toISOString(), week.to.toISOString()]).toEqual([
      firstDay,
      from,
      to,
    ]);
  });
});

describe("reading the time zone switch-over", () => {
  it("adds the old zone and its last closing instant to the calendar", async () => {
    expect(await readers(changes.west).readWeekCalendar(USER)).toEqual({
      timeZone: NY,
      weekStartDay: "monday",
      previousZone: { timeZone: HCM, until: "2026-12-06T17:00:00.000Z" },
    });
  });
  it("adds nothing when the zone was never changed", async () => {
    expect(await readers(null).readWeekCalendar(USER)).toEqual({
      timeZone: HCM,
      weekStartDay: "monday",
    });
  });
  it("throws when the switch-over cannot be read, so the event is redelivered", async () => {
    await expect(readers(changes.west, 500).readWeekCalendar(USER)).rejects.toThrow();
  });
});

// HCM to New York in one week, then New York to Tokyo in the next: the first switch-over is only
// kept in `earlier`, and the week from 2026-12-07 still starts at the instant it closed.
const twice = {
  fromZone: NY,
  toZone: "Asia/Tokyo",
  switchesAt: "2026-12-14T05:00:00.000Z",
  earlier: [{ fromZone: HCM, switchesAt: "2026-12-06T17:00:00.000Z" }],
};

describe("week boundaries after repeated time zone changes", () => {
  it.each([
    [
      "the last hours of the closed week",
      "2026-12-06T16:59:59.999Z",
      "2026-11-30",
      "2026-11-29T17:00:00.000Z",
      "2026-12-06T17:00:00.000Z",
    ],
    [
      "the closing instant itself",
      "2026-12-06T17:00:00.000Z",
      "2026-12-07",
      "2026-12-06T17:00:00.000Z",
      "2026-12-14T05:00:00.000Z",
    ],
    [
      "before New York's midnight",
      "2026-12-06T20:00:00.000Z",
      "2026-12-07",
      "2026-12-06T17:00:00.000Z",
      "2026-12-14T05:00:00.000Z",
    ],
    [
      "the week in the newest zone",
      "2026-12-14T05:00:00.000Z",
      "2026-12-14",
      "2026-12-14T05:00:00.000Z",
      "2026-12-20T15:00:00.000Z",
    ],
  ])("%s", async (_name, at, firstDay, from, to) => {
    const calendar = await readers(twice).readWeekCalendar(USER);
    const week = userWeekOf(new Date(at), calendar);
    expect([week.firstDay, week.from.toISOString(), week.to.toISOString()]).toEqual([
      firstDay,
      from,
      to,
    ]);
  });

  it("ignores a malformed earlier entry", async () => {
    const broken = { ...twice, earlier: [{ fromZone: HCM, switchesAt: "soon" }, null] };
    expect(await readers(broken as never).readWeekCalendar(USER)).toEqual({
      timeZone: "Asia/Tokyo",
      weekStartDay: "monday",
      previousZone: { timeZone: NY, until: "2026-12-14T05:00:00.000Z" },
    });
  });
});
