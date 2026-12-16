import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { DaysResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { deriveDayOutcome, type OutcomeBlock } from "../src/day-outcome";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

const b = (state: string, minutesLate: number | null = null): OutcomeBlock => ({
  occurrence: { state: state as OutcomeBlock["occurrence"]["state"], minutesLate },
});

describe("deriveDayOutcome", () => {
  const table: [string, OutcomeBlock[], string][] = [
    ["no blocks", [], "nothing_yet"],
    ["all upcoming", [b("upcoming"), b("upcoming")], "nothing_yet"],
    ["all done on time", [b("done", 0), b("finished_early", 2)], "all_done"],
    ["done within grace", [b("done", 5)], "all_done"],
    ["done past grace", [b("done", 6)], "something_late"],
    ["a missed block", [b("done", 0), b("missed")], "something_late"],
    ["late beats running", [b("missed"), b("in_progress", 3)], "something_late"],
    ["a block running", [b("done", 0), b("in_progress", 1)], "in_progress"],
    ["some done, rest ahead", [b("done", 0), b("upcoming")], "in_progress"],
    ["only leave", [b("leave_granted")], "nothing_yet"],
    ["done and leave", [b("done", 0), b("leave_granted")], "all_done"],
  ];
  it.each(table)("%s", (_n, blocks, want) => {
    expect(deriveDayOutcome(blocks, 5)).toBe(want);
  });
});

async function setup(settings: Record<string, unknown> = {}) {
  const clock = new Date("2026-12-16T05:00:00Z"); // 12:00 local Wed
  const app = await createApp(config, {
    now: () => clock,
    readSettings: async () => ({ "calendar.time_zone": "Asia/Ho_Chi_Minh", ...settings }),
  });
  const get = (q: string, headers: Record<string, string> = H) =>
    app.inject({ method: "GET", url: `/timetable-rows/days${q}`, headers });
  const row = (over: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/timetable-rows",
      headers: H,
      payload: {
        start: "09:00",
        end: "10:00",
        name: "Deep work",
        type: "task",
        monitored: true,
        repeatDays: ["wednesday", "thursday"],
        ...over,
      },
    });
  return { app, get, row };
}

describe("GET /timetable-rows/days", () => {
  it("returns one entry per date with outcome and blocks", async () => {
    const { get, row } = await setup();
    await row({});
    const res = await get("?from=2026-12-16&to=2026-12-18");
    expect(res.statusCode).toBe(200);
    expect(DaysResponseSchema.safeParse(res.json()).success).toBe(true);
    const days = res.json().data.days as { date: string; outcome: string; blocks: unknown[] }[];
    expect(days.map((d) => d.date)).toEqual(["2026-12-16", "2026-12-17", "2026-12-18"]);
    // Wed 09:00-10:00 local ended before 12:00 with no plan task: missed.
    expect(days[0]!.outcome).toBe("something_late");
    expect(days[0]!.blocks).toHaveLength(1);
    expect(days[1]!.outcome).toBe("nothing_yet");
    expect(days[2]!.blocks).toHaveLength(0);
  });

  it("marks a day off", async () => {
    const { app, get, row } = await setup();
    await row({});
    await app.inject({
      method: "POST",
      url: "/days-off",
      headers: H,
      payload: { date: "2026-12-17" },
    });
    const days = (await get("?from=2026-12-17&to=2026-12-17")).json().data.days;
    expect(days[0]).toMatchObject({ dayOff: true, outcome: "nothing_yet", blocks: [] });
  });

  it("accepts a single day", async () => {
    const { get } = await setup();
    expect((await get("?from=2026-12-16&to=2026-12-16")).statusCode).toBe(200);
  });

  const bad: [string, string][] = [
    ["from after to", "?from=2026-12-18&to=2026-12-16"],
    ["missing to", "?from=2026-12-18"],
    ["bad date", "?from=nope&to=2026-12-16"],
    ["span over the default max", "?from=2026-12-01&to=2027-02-01"],
  ];
  it.each(bad)("rejects %s", async (_n, q) => {
    const { get } = await setup();
    const res = await get(q);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("schedule.invalid_request");
  });

  it("takes the max span from the setting", async () => {
    const { get } = await setup({ "schedule.days_range_max_days": 3 });
    expect((await get("?from=2026-12-16&to=2026-12-18")).statusCode).toBe(200);
    expect((await get("?from=2026-12-16&to=2026-12-19")).statusCode).toBe(400);
  });

  it("needs a user", async () => {
    const { get } = await setup();
    expect((await get("?from=2026-12-16&to=2026-12-16", {})).statusCode).toBe(401);
  });
});
