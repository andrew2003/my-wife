import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

const row = (over: Record<string, unknown> = {}) => ({
  start: "09:00",
  end: "10:00",
  name: "Deep work",
  type: "task",
  monitored: true,
  repeatDays: ["monday", "wednesday"],
  ...over,
});

async function setup() {
  let at = new Date("2026-11-25T08:00:00Z");
  const app = await createApp(config, { now: () => at });
  const setNow = (d: string) => (at = new Date(d));
  const save = (payload: unknown, url = "/timetable-rows", method: "POST" | "PUT" = "POST") =>
    app.inject({ method, url, headers: H, payload: payload as object });
  return { app, save, setNow };
}

describe("timetable rows: overlap", () => {
  it("refuses a row that overlaps another on a shared day, linking the field", async () => {
    const { save } = await setup();
    expect((await save(row())).statusCode).toBe(201);
    const res = await save(row({ name: "Study", start: "09:30", end: "10:30" }));
    expect(res.statusCode).toBe(422);
    const err = res.json().error.details[0];
    expect(err).toMatchObject({ code: "overlap", field: "start", day: "monday" });
    expect(typeof err.otherRowId).toBe("string");
  });

  it("accepts touching blocks and blocks on different days", async () => {
    const { save } = await setup();
    await save(row());
    expect((await save(row({ start: "10:00", end: "11:00" }))).statusCode).toBe(201);
    expect((await save(row({ repeatDays: ["tuesday"] }))).statusCode).toBe(201);
  });
});

describe("timetable rows: completeness", () => {
  it.each([
    [{ name: "  " }, "name", "required"],
    [{ type: "other" }, "type", "required"],
    [{ type: undefined }, "type", "required"],
    [{ start: "10:00", end: "09:00" }, "end", "end_before_start"],
    [{ start: "10:00", end: "10:00" }, "end", "end_before_start"],
    [{ start: "bad" }, "start", "required"],
    [{ repeatDays: [] }, "repeatDays", "required"],
    [{ repeatDays: undefined }, "repeatDays", "required"],
    [{ repeatDays: ["monday", "funday"] }, "repeatDays", "required"],
  ])("refuses %j with %s", async (over, field, code) => {
    const { save } = await setup();
    const res = await save(row(over));
    expect(res.statusCode).toBe(422);
    expect(res.json().error.details).toContainEqual(expect.objectContaining({ field, code }));
  });
});

describe("timetable rows: lock", () => {
  it("saves a row locked and refuses edits until it is opened; saving locks it again", async () => {
    const { save, app } = await setup();
    const created = (await save(row())).json().data.row;
    expect(created.locked).toBe(true);
    const blocked = await save(row({ name: "New" }), `/timetable-rows/${created.id}`, "PUT");
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("schedule.row_locked");

    const opened = await app.inject({
      method: "POST",
      url: `/timetable-rows/${created.id}/open`,
      headers: H,
    });
    expect(opened.json().data.row.locked).toBe(false);
    const saved = await save(row({ name: "New" }), `/timetable-rows/${created.id}`, "PUT");
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data.row).toMatchObject({ name: "New", locked: true });
  });

  it("does not compare a row with itself", async () => {
    const { save, app } = await setup();
    const a = (await save(row())).json().data.row;
    await app.inject({ method: "POST", url: `/timetable-rows/${a.id}/open`, headers: H });
    expect((await save(row({ end: "10:30" }), `/timetable-rows/${a.id}`, "PUT")).statusCode).toBe(
      200,
    );
    const list = await app.inject({ method: "GET", url: "/timetable-rows", headers: H });
    expect(list.json().data.rows).toHaveLength(1);
  });

  it("is per user", async () => {
    const { app, save } = await setup();
    await save(row());
    const other = await app.inject({
      method: "GET",
      url: "/timetable-rows",
      headers: { "x-user-id": "u2" },
    });
    expect(other.json().data.rows).toHaveLength(0);
  });
});

describe("timetable rows: other cases", () => {
  it("starts empty", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/timetable-rows", headers: H });
    expect(res.json().data.rows).toEqual([]);
  });

  it("refuses a PUT that overlaps another row with 422", async () => {
    const { save, app } = await setup();
    await save(row());
    const b = (await save(row({ start: "11:00", end: "12:00" }))).json().data.row;
    await app.inject({ method: "POST", url: `/timetable-rows/${b.id}/open`, headers: H });
    const res = await save(row({ start: "09:30", end: "11:30" }), `/timetable-rows/${b.id}`, "PUT");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.details[0]).toMatchObject({ code: "overlap", field: "start" });
  });

  it("answers 404 for an unknown row on PUT and open", async () => {
    const { save, app } = await setup();
    expect((await save(row(), "/timetable-rows/nope", "PUT")).statusCode).toBe(404);
    const open = await app.inject({ method: "POST", url: "/timetable-rows/nope/open", headers: H });
    expect(open.statusCode).toBe(404);
  });

  it("answers 401 without a user header", async () => {
    const { app } = await setup();
    for (const [method, url] of [
      ["GET", "/timetable-rows"],
      ["POST", "/timetable-rows"],
      ["PUT", "/timetable-rows/x"],
      ["POST", "/timetable-rows/x/open"],
      ["GET", "/timetable-rows/day/2026-11-23"],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === "GET" ? undefined : row() });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

describe("timetable rows: repeat days", () => {
  it("shows a block on each of its weekdays, ordered by start", async () => {
    const { save, app, setNow } = await setup();
    // Created on the Monday, so that every shown day is on or after the creation day.
    setNow("2026-11-23T08:00:00Z");
    await save(row({ name: "Late", start: "14:00", end: "15:00" }));
    await save(row({ name: "Early" }));
    const day = async (date: string) =>
      (await app.inject({ method: "GET", url: `/timetable-rows/day/${date}`, headers: H }))
        .json()
        .data.blocks.map((b: { name: string }) => b.name);
    expect(await day("2026-11-23")).toEqual(["Early", "Late"]); // Monday
    expect(await day("2026-11-25")).toEqual(["Early", "Late"]); // Wednesday
    expect(await day("2026-11-24")).toEqual([]); // Tuesday
  });
});
