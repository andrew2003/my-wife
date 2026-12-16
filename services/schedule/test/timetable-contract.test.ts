import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  DayTimetableResponseSchema,
  DaysOffResponseSchema,
  DaysResponseSchema,
  SaveTimetableRowResponseSchema,
  TimetableRowResponseSchema,
  TimetableRowsResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
const input = {
  start: "09:00",
  end: "11:00",
  name: "Deep work",
  type: "task",
  monitored: true,
  repeatDays: ["monday", "wednesday"],
};

/** Wednesday 2026-11-25; the next week starts Monday 2026-11-30. */
async function setup() {
  let at = new Date("2026-11-25T08:00:00Z");
  const app = await createApp(config, { now: () => at, readSettings: async () => ({}) });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: H, payload });
  return { call, setNow: (d: string) => (at = new Date(d)) };
}

/** A row with a pending lowering (monitoring turned off from next week). */
async function lowered(call: Awaited<ReturnType<typeof setup>>["call"]) {
  const id = (await call("POST", "/timetable-rows", input)).json().data.row.id as string;
  await call("POST", `/timetable-rows/${id}/open`);
  const saved = await call("PUT", `/timetable-rows/${id}`, { ...input, monitored: false });
  return { id, saved };
}

type Parser = { safeParse(value: unknown): { success: boolean; error?: { message: string } } };
const valid = (schema: Parser, res: { json(): unknown }) => {
  const parsed = schema.safeParse(res.json());
  expect(parsed.error?.message).toBeUndefined();
};

describe("timetable routes follow the contract", () => {
  it("row routes, including a pending lowering", async () => {
    const { call } = await setup();
    const { id, saved } = await lowered(call);
    valid(SaveTimetableRowResponseSchema, saved);
    valid(TimetableRowsResponseSchema, await call("GET", "/timetable-rows"));
    valid(TimetableRowResponseSchema, await call("POST", `/timetable-rows/${id}/open`));
    valid(TimetableRowResponseSchema, await call("POST", `/timetable-rows/${id}/cancel-pending`));
    valid(TimetableRowResponseSchema, await call("POST", `/timetable-rows/${id}/cancel-pending`));
  });

  it.each([
    ["required", { name: "" }],
    ["end_before_start", { end: "08:00" }],
    ["overlap", { name: "Study" }],
  ])("422 %s", async (code, over) => {
    const { call } = await setup();
    await call("POST", "/timetable-rows", input);
    const res = await call("POST", "/timetable-rows", { ...input, ...over });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.details[0].code).toBe(code);
    valid(SaveTimetableRowResponseSchema, res);
  });

  it("day and days validate for a row with a pending lowering", async () => {
    const { call } = await setup();
    await lowered(call);
    const day = await call("GET", "/timetable-rows/day/2026-11-25");
    expect(day.json().data.blocks[0].pendingChange).not.toBeNull();
    valid(DayTimetableResponseSchema, day);
    valid(
      DaysResponseSchema,
      await call("GET", "/timetable-rows/days?from=2026-11-25&to=2026-11-30"),
    );
  });

  it("days-off routes", async () => {
    const { call } = await setup();
    valid(DaysOffResponseSchema, await call("POST", "/days-off", { date: "2026-11-30" }));
    valid(DaysOffResponseSchema, await call("GET", "/days-off"));
    valid(DaysOffResponseSchema, await call("DELETE", "/days-off/2026-11-30"));
  });
});

describe("DELETE /days-off/:date", () => {
  it("refuses a past day off and keeps it", async () => {
    const { call, setNow } = await setup();
    await call("POST", "/days-off", { date: "2026-11-25" });
    setNow("2026-11-26T08:00:00Z");
    const res = await call("DELETE", "/days-off/2026-11-25");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("schedule.day_off_past");
    expect((await call("GET", "/days-off")).json().data.dates).toEqual(["2026-11-25"]);
  });

  it("removes today's day off and refuses a malformed date", async () => {
    const { call } = await setup();
    await call("POST", "/days-off", { date: "2026-11-25" });
    expect((await call("DELETE", "/days-off/2026-11-25")).statusCode).toBe(200);
    const bad = await call("DELETE", "/days-off/soon");
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("schedule.invalid_request");
  });
});
