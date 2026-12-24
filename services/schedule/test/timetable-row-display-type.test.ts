import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  DayTimetableResponseSchema,
  SaveTimetableRowResponseSchema,
  TimetableRowsResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };
/** A Saturday, after the 12:00 lunch block has ended in the default time zone. */
const NOW = new Date("2026-11-28T08:00:00Z");
const DATE = "2026-11-28";

const row = (over: Record<string, unknown> = {}) => ({
  start: "09:00",
  end: "10:00",
  name: "Deep work",
  type: "task",
  monitored: false,
  repeatDays: ["saturday"],
  ...over,
});

async function setup(routineStore = createMemoryRoutineStore()) {
  const app = await createApp(config, { now: () => NOW, routineStore });
  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
    app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
  const create = async (over: Record<string, unknown> = {}) => {
    const res = await call("POST", "/timetable-rows", row(over));
    expect(res.statusCode).toBe(201);
    return SaveTimetableRowResponseSchema.parse(res.json()) && res.json().data.row;
  };
  const edit = async (id: string, over: Record<string, unknown>) => {
    await call("POST", `/timetable-rows/${id}/open`);
    return call("PUT", `/timetable-rows/${id}`, row(over));
  };
  const rows = async () => {
    const body = (await call("GET", "/timetable-rows")).json();
    TimetableRowsResponseSchema.parse(body);
    return body.data.rows;
  };
  const blocks = async () => {
    const body = (await call("GET", `/timetable-rows/day/${DATE}`)).json();
    DayTimetableResponseSchema.parse(body);
    return body.data.blocks;
  };
  return { call, create, edit, rows, blocks };
}

describe("timetable rows: display type", () => {
  it.each(["work", "study", "routine", "rest"])("stores and returns %s", async (displayType) => {
    const { create, rows, blocks } = await setup();
    expect((await create({ displayType })).displayType).toBe(displayType);
    expect((await rows())[0].displayType).toBe(displayType);
    expect((await blocks())[0].displayType).toBe(displayType);
  });

  it.each([
    ["task", "work"],
    ["routine_block", "routine"],
  ])("derives the display type of a %s row saved without one", async (type, displayType) => {
    const { create, rows, blocks } = await setup();
    expect((await create({ type })).displayType).toBe(displayType);
    expect((await rows())[0].displayType).toBe(displayType);
    expect((await blocks())[0].displayType).toBe(displayType);
  });

  it("keeps the stored type on an edit without one while the kind is unchanged", async () => {
    const { create, edit, rows } = await setup();
    const { id } = await create({ displayType: "study" });
    expect((await edit(id, { name: "English" })).statusCode).toBe(200);
    expect((await rows())[0].displayType).toBe("study");
  });

  it("derives again when an edit without one changes the kind", async () => {
    const { create, edit, rows } = await setup();
    const { id } = await create({ displayType: "study" });
    await edit(id, { type: "routine_block" });
    expect((await rows())[0].displayType).toBe("routine");
  });

  it("applies a new display type at once, also beside a pending loosening", async () => {
    const { create, edit } = await setup();
    const { id } = await create({ monitored: true });
    const saved = (await edit(id, { monitored: false, displayType: "rest" })).json().data.row;
    expect(saved).toMatchObject({ displayType: "rest", monitored: true });
    expect(saved.pendingChange).not.toBeNull();
  });

  it("refuses an unknown display type on its field", async () => {
    const { call } = await setup();
    const res = await call("POST", "/timetable-rows", row({ displayType: "break" }));
    expect(res.statusCode).toBe(422);
    expect(res.json().error.details).toContainEqual({ code: "required", field: "displayType" });
  });

  // Penalties rest on the kind (`task`, `routine_block`) only; the display type is for show.
  it.each([
    ["task", "09:00", "10:00"],
    ["routine_block", "12:00", "13:00"],
  ])("a %s block is judged the same whatever its display type", async (type, start, end) => {
    const occurrences = [];
    for (const displayType of ["work", "study", "routine", "rest"]) {
      // Seen the day before, so the block counts (#1394).
      const seen = createMemoryRoutineStore();
      seen.putFirstSeen("u1", "2026-11-27T00:00:00.000Z");
      const { create, blocks } = await setup(seen);
      await create({ type, start, end, displayType });
      occurrences.push((await blocks())[0].occurrence);
    }
    expect(occurrences[0]).toMatchObject({ state: "missed" });
    for (const other of occurrences) expect(other).toEqual(occurrences[0]);
  });
});
