import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createMemoryStore } from "../src/index";
import { isValidTimeZone, planTimeZoneChange } from "../src/time-zone";

// Wednesday 2026-01-07 10:00 in Asia/Ho_Chi_Minh (UTC+7) = 03:00Z.
const WED = new Date("2026-01-07T03:00:00Z");

describe("planTimeZoneChange", () => {
  it("keeps the running week closing instant and closes the next week in the new zone", () => {
    const plan = planTimeZoneChange({
      now: WED,
      fromZone: "Asia/Ho_Chi_Minh",
      toZone: "America/New_York",
      weekStartDay: "monday",
    });
    // Running week: Mon 5 Jan - Sun 11 Jan; ends Mon 12 Jan 00:00 at UTC+7 = Sun 17:00Z.
    expect(plan.runningWeekClosesAt).toBe("2026-01-11T17:00:00.000Z");
    // Next week ends Mon 19 Jan 00:00 at UTC-5 = 05:00Z.
    expect(plan.nextWeekClosesAt).toBe("2026-01-19T05:00:00.000Z");
  });

  it.each([
    ["sunday", "2026-01-10T17:00:00.000Z"],
    ["wednesday", "2026-01-13T17:00:00.000Z"],
  ] as const)("honours week start day %s", (weekStartDay, running) => {
    const plan = planTimeZoneChange({
      now: WED,
      fromZone: "Asia/Ho_Chi_Minh",
      toZone: "Asia/Ho_Chi_Minh",
      weekStartDay,
    });
    expect(plan.runningWeekClosesAt).toBe(running);
  });

  it("uses the old zone local day to find the running week", () => {
    // Sun 11 Jan 18:00Z is already Monday 12 Jan 01:00 at UTC+7: a new week runs.
    const plan = planTimeZoneChange({
      now: new Date("2026-01-11T18:00:00Z"),
      fromZone: "Asia/Ho_Chi_Minh",
      toZone: "Asia/Ho_Chi_Minh",
      weekStartDay: "monday",
    });
    expect(plan.runningWeekClosesAt).toBe("2026-01-18T17:00:00.000Z");
  });

  it("handles a DST week (spring forward in the new zone)", () => {
    // Sat 2026-03-07 12:00Z; New York springs forward on Sun 2026-03-08.
    const plan = planTimeZoneChange({
      now: new Date("2026-03-07T12:00:00Z"),
      fromZone: "Asia/Ho_Chi_Minh",
      toZone: "America/New_York",
      weekStartDay: "monday",
    });
    expect(plan.runningWeekClosesAt).toBe("2026-03-08T17:00:00.000Z");
    // Mon 2026-03-16 00:00 EDT (UTC-4).
    expect(plan.nextWeekClosesAt).toBe("2026-03-16T04:00:00.000Z");
  });

  it("handles a half-hour zone", () => {
    const plan = planTimeZoneChange({
      now: WED,
      fromZone: "Asia/Ho_Chi_Minh",
      toZone: "Asia/Kolkata",
      weekStartDay: "monday",
    });
    // Mon 2026-01-19 00:00 at UTC+5:30 = Sun 18:30Z.
    expect(plan.nextWeekClosesAt).toBe("2026-01-18T18:30:00.000Z");
  });

  it("validates IANA zone names", () => {
    expect(isValidTimeZone("Europe/Paris")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

describe("PUT /settings calendar.time_zone", () => {
  function setup() {
    const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
    const events: EventEnvelope[] = [];
    const app = createApp(config, {
      store: createMemoryStore(),
      now: () => WED,
      publish: (e) => {
        events.push(e);
      },
    });
    return { app, events };
  }
  const put = (app: ReturnType<typeof setup>["app"], value: unknown) =>
    app.inject({
      method: "PUT",
      url: "/settings",
      headers: { "x-user-id": "u1" },
      payload: { key: "calendar.time_zone", value },
    });

  it("applies from the end of the running week and announces the changed key", async () => {
    const { app, events } = setup();
    const res = await put(app, "America/New_York");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.effectiveFrom).toBe("2026-01-11T17:00:00.000Z");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "user.updated",
      payload: { changedKeys: ["calendar.time_zone"] },
    });
    expect(parseEvent(events[0]!).success).toBe(true);
  });

  it("rejects an unknown zone without emitting", async () => {
    const { app, events } = setup();
    expect((await put(app, "Mars/Olympus")).statusCode).toBe(400);
    expect(events).toHaveLength(0);
  });

  it("does nothing for the same zone", async () => {
    const { app, events } = setup();
    const res = await put(app, "Asia/Ho_Chi_Minh");
    expect(res.statusCode).toBe(200);
    expect(events).toHaveLength(0);
    const sw = await app.inject({
      method: "GET",
      url: "/settings/time-zone-switch",
      headers: { "x-user-id": "u1" },
    });
    expect(sw.json().data.switch).toBeNull();
  });

  it("rejects a non-string zone", async () => {
    const { app, events } = setup();
    expect((await put(app, 42)).statusCode).toBe(400);
    expect((await put(app, null)).statusCode).toBe(400);
    expect(events).toHaveLength(0);
  });

  it("uses the default week start day when none is set", async () => {
    const { app } = setup();
    // Default is monday: Wednesday 2026-01-07 closes on Monday 12 Jan (UTC+7).
    expect((await put(app, "Europe/Paris")).json().data.effectiveFrom).toBe(
      "2026-01-11T17:00:00.000Z",
    );
  });

  it("persists the switch-over so the old-zone close is kept", async () => {
    const { app } = setup();
    await put(app, "America/New_York");
    const sw = await app.inject({
      method: "GET",
      url: "/settings/time-zone-switch",
      headers: { "x-user-id": "u1" },
    });
    expect(sw.json().data.switch).toMatchObject({
      fromZone: "Asia/Ho_Chi_Minh",
      toZone: "America/New_York",
      switchesAt: "2026-01-11T17:00:00.000Z",
      nextWeekClosesAt: "2026-01-19T05:00:00.000Z",
    });
    const values = (
      await app.inject({ method: "GET", url: "/settings", headers: { "x-user-id": "u1" } })
    ).json().data.values;
    expect(values["internal.time_zone_switch"]).toBeUndefined();
  });
});

// No zone below observes daylight saving. UTC offsets: HCM +7, Tokyo +9, Dubai +4, Kolkata +5:30.
const HCM = "Asia/Ho_Chi_Minh";
const TOKYO = "Asia/Tokyo";
const DUBAI = "Asia/Dubai";
const KOLKATA = "Asia/Kolkata";

type Step = [at: string, toZone: string];
type Expected = [
  fromZone: string,
  switchesAt: string,
  nextWeekClosesAt: string,
  earlier?: [fromZone: string, switchesAt: string][],
];

// The week from Monday 2026-01-05 closes in HCM at 2026-01-11T17:00Z. Every user starts in HCM.
const SEQUENCES: [name: string, steps: Step[], expected: Expected][] = [
  [
    "a second change",
    [
      ["2026-01-07T03:00:00Z", TOKYO],
      ["2026-01-08T03:00:00Z", DUBAI],
    ],
    [HCM, "2026-01-11T17:00:00.000Z", "2026-01-18T20:00:00.000Z"],
  ],
  [
    "a revert",
    [
      ["2026-01-07T03:00:00Z", TOKYO],
      ["2026-01-08T03:00:00Z", HCM],
    ],
    [HCM, "2026-01-11T17:00:00.000Z", "2026-01-18T17:00:00.000Z"],
  ],
  [
    "a third change after the new zone's own week end",
    [
      ["2026-01-07T03:00:00Z", DUBAI],
      ["2026-01-08T03:00:00Z", TOKYO],
      // Past Monday 00:00 in Tokyo, before the original close.
      ["2026-01-11T16:00:00Z", KOLKATA],
    ],
    [HCM, "2026-01-11T17:00:00.000Z", "2026-01-18T18:30:00.000Z"],
  ],
  [
    "a change at the instant the week closes",
    [
      ["2026-01-07T03:00:00Z", TOKYO],
      ["2026-01-11T17:00:00Z", DUBAI],
    ],
    [
      TOKYO,
      "2026-01-18T15:00:00.000Z",
      "2026-01-25T20:00:00.000Z",
      [[HCM, "2026-01-11T17:00:00.000Z"]],
    ],
  ],
  [
    "a change in the next week while the new zone is still on the closed week's last day",
    [
      ["2026-01-07T03:00:00Z", DUBAI],
      // Sunday 22:00 in Dubai.
      ["2026-01-11T18:00:00Z", TOKYO],
    ],
    [
      DUBAI,
      "2026-01-18T20:00:00.000Z",
      "2026-01-25T15:00:00.000Z",
      [[HCM, "2026-01-11T17:00:00.000Z"]],
    ],
  ],
  [
    "a revert in the next week",
    [
      ["2026-01-07T03:00:00Z", DUBAI],
      ["2026-01-11T18:00:00Z", HCM],
      ["2026-01-14T03:00:00Z", DUBAI],
    ],
    [
      DUBAI,
      "2026-01-18T20:00:00.000Z",
      "2026-01-25T20:00:00.000Z",
      [[HCM, "2026-01-11T17:00:00.000Z"]],
    ],
  ],
  [
    "a change weeks later",
    [
      ["2026-01-07T03:00:00Z", TOKYO],
      ["2026-01-21T03:00:00Z", DUBAI],
    ],
    [
      TOKYO,
      "2026-01-25T15:00:00.000Z",
      "2026-02-01T20:00:00.000Z",
      [[HCM, "2026-01-11T17:00:00.000Z"]],
    ],
  ],
  [
    "a change in each of three weeks",
    [
      ["2026-01-07T03:00:00Z", TOKYO],
      ["2026-01-14T03:00:00Z", DUBAI],
      ["2026-01-21T03:00:00Z", KOLKATA],
    ],
    [
      DUBAI,
      "2026-01-25T20:00:00.000Z",
      "2026-02-01T18:30:00.000Z",
      [
        [HCM, "2026-01-11T17:00:00.000Z"],
        [TOKYO, "2026-01-18T15:00:00.000Z"],
      ],
    ],
  ],
];

describe("repeated time zone changes", () => {
  it.each(SEQUENCES)("keeps the running week close: %s", async (_name, steps, expected) => {
    const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
    const clock = { now: WED };
    const app = createApp(config, { store: createMemoryStore(), now: () => clock.now });
    const headers = { "x-user-id": "u1" };
    let effectiveFrom = "";
    for (const [at, toZone] of steps) {
      clock.now = new Date(at);
      const res = await app.inject({
        method: "PUT",
        url: "/settings",
        headers,
        payload: { key: "calendar.time_zone", value: toZone },
      });
      expect(res.statusCode).toBe(200);
      effectiveFrom = res.json().data.effectiveFrom;
    }
    const sw = await app.inject({ method: "GET", url: "/settings/time-zone-switch", headers });
    const [fromZone, switchesAt, nextWeekClosesAt, earlier] = expected;
    expect(sw.json().data.switch).toEqual({
      fromZone,
      toZone: steps.at(-1)![1],
      changedAt: clock.now.toISOString(),
      switchesAt,
      nextWeekClosesAt,
      ...(earlier ? { earlier: earlier.map(([z, at]) => ({ fromZone: z, switchesAt: at })) } : {}),
    });
    expect(effectiveFrom).toBe(switchesAt);
  });
});
