import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createTimetableRows } from "../src/timetable-rows";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const everyDay = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const input = {
  start: "09:00",
  end: "11:00",
  name: "Deep work",
  type: "task",
  monitored: false,
  repeatDays: everyDay,
};

/** Wednesday 2026-11-25. */
async function setup() {
  const app = await createApp(config, {
    now: () => new Date("2026-11-25T08:00:00Z"),
    readSettings: async () => ({}),
  });
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: H, payload });
  const blocks = async (from: string, to: string) =>
    (await call("GET", `/timetable-rows/days?from=${from}&to=${to}`))
      .json()
      .data.days.map((d: { date: string; blocks: unknown[] }) => [d.date, d.blocks.length]);
  return { call, blocks };
}

describe("a row before the day it was created", () => {
  it("is not shown on earlier days, so it is not missed there", async () => {
    const { call, blocks } = await setup();
    expect((await call("POST", "/timetable-rows", input)).statusCode).toBe(201);
    expect(await blocks("2026-11-23", "2026-11-26")).toEqual([
      ["2026-11-23", 0],
      ["2026-11-24", 0],
      ["2026-11-25", 1],
      ["2026-11-26", 1],
    ]);
  });

  it("is not on the single-day view of an earlier day", async () => {
    const { call } = await setup();
    await call("POST", "/timetable-rows", input);
    const res = await call("GET", "/timetable-rows/day/2026-11-24");
    expect(res.json().data.blocks).toEqual([]);
  });

  it("holds for seeded rows from the day of the seed", () => {
    const rows = createTimetableRows();
    rows.seed("u1", [{ ...input, repeatDays: ["monday", "tuesday"] } as never], "2026-11-24");
    expect(rows.on("u1", "2026-11-23")).toEqual([]);
    expect(rows.on("u1", "2026-11-24")).toHaveLength(1);
  });
});
