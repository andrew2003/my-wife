import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

const row = (over: Record<string, unknown> = {}) => ({
  start: "09:00",
  end: "11:00",
  name: "Deep work",
  type: "task",
  monitored: true,
  repeatDays: ["monday", "wednesday"],
  ...over,
});

/** Wednesday 2026-11-25 08:00Z; the next week starts Monday 2026-11-30 (local). */
async function setup(settings: Record<string, unknown> = {}) {
  let at = new Date("2026-11-25T08:00:00Z");
  const app = await createApp(config, { now: () => at, readSettings: async () => settings });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: H, payload });
  const create = async (body = row()) =>
    (await call("POST", "/timetable-rows", body)).json().data.row;
  const edit = async (id: string, body: object) => {
    await call("POST", `/timetable-rows/${id}/open`);
    return call("PUT", `/timetable-rows/${id}`, body);
  };
  const day = async (date: string) =>
    (await call("GET", `/timetable-rows/day/${date}`)).json().data;
  return { call, create, edit, day, setNow: (d: string) => (at = new Date(d)) };
}

describe("days off", () => {
  it("removes the day's blocks, so nothing is monitored and no late_start can arise", async () => {
    const { call, create, day } = await setup();
    await create();
    expect((await day("2026-11-30")).blocks).toHaveLength(1);
    const res = await call("POST", "/days-off", { date: "2026-11-30" });
    expect(res.statusCode).toBe(201);
    expect(await day("2026-11-30")).toMatchObject({ dayOff: true, blocks: [] });
    expect((await day("2026-11-25")).blocks).toHaveLength(1);
    expect((await day("2026-11-25")).dayOff).toBe(false);
  });

  it("lists days off and brings the blocks back when the day off is removed", async () => {
    const { call, create, day } = await setup();
    await create();
    await call("POST", "/days-off", { date: "2026-11-30" });
    expect((await call("GET", "/days-off")).json().data.dates).toEqual(["2026-11-30"]);
    expect((await call("DELETE", "/days-off/2026-11-30")).statusCode).toBe(200);
    expect((await day("2026-11-30")).blocks).toHaveLength(1);
    expect((await call("DELETE", "/days-off/2026-11-30")).statusCode).toBe(404);
  });

  it.each([
    ["not a date", "schedule.invalid_request"],
    ["2026-11-24", "schedule.day_off_past"],
  ])("refuses %s", async (date, code) => {
    const { call } = await setup();
    const res = await call("POST", "/days-off", { date });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.json().error.code).toBe(code);
  });
});

describe("pending lowering of a monitored block", () => {
  it.each([
    ["monitored off", { monitored: false }],
    ["shortened at the end", { end: "10:00" }],
    ["shortened at the start", { start: "10:00" }],
    ["a day removed", { repeatDays: ["monday"] }],
  ])("stores %s as a pending change and keeps the block monitored this week", async (_n, over) => {
    const { create, edit, day } = await setup();
    const created = await create();
    const res = await edit(created.id, row(over));
    expect(res.statusCode).toBe(200);
    const saved = res.json().data.row;
    expect(saved.monitored).toBe(true);
    expect(saved.start).toBe("09:00");
    expect(saved.end).toBe("11:00");
    expect(saved.pendingChange).toMatchObject({ effectiveDate: "2026-11-30" });
    expect(typeof saved.pendingChange.effectiveFrom).toBe("string");
    // Wednesday this week: still monitored and unchanged.
    expect((await day("2026-11-25")).blocks[0]).toMatchObject({ monitored: true, end: "11:00" });
  });

  it("applies from the next week start", async () => {
    const { create, edit, day, call, setNow } = await setup();
    const created = await create();
    await edit(created.id, row({ monitored: false }));
    expect((await day("2026-11-30")).blocks[0].monitored).toBe(false);
    setNow("2026-11-30T05:00:00Z");
    const rows = (await call("GET", "/timetable-rows")).json().data.rows;
    expect(rows[0]).toMatchObject({ monitored: false, pendingChange: null });
  });

  it("uses the configured week start day", async () => {
    const { create, edit } = await setup({ "calendar.week_start_day": "sunday" });
    const created = await create();
    const saved = (await edit(created.id, row({ monitored: false }))).json().data.row;
    expect(saved.pendingChange.effectiveDate).toBe("2026-11-29");
  });

  it("cancelling removes the pending change", async () => {
    const { create, edit, call, day } = await setup();
    const created = await create();
    await edit(created.id, row({ monitored: false }));
    const res = await call("POST", `/timetable-rows/${created.id}/cancel-pending`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.row.pendingChange).toBeNull();
    expect((await day("2026-11-30")).blocks[0].monitored).toBe(true);
    expect((await call("POST", `/timetable-rows/${created.id}/cancel-pending`)).statusCode).toBe(
      404,
    );
  });

  it("applies name and type changes at once while the lowering waits", async () => {
    const { create, edit } = await setup();
    const created = await create();
    const saved = (await edit(created.id, row({ monitored: false, name: "Study" }))).json().data
      .row;
    expect(saved.name).toBe("Study");
    expect(saved.monitored).toBe(true);
  });

  it("a later save with a different change replaces the pending change", async () => {
    const { create, edit } = await setup();
    const created = await create();
    await edit(created.id, row({ monitored: false }));
    const again = (await edit(created.id, row({ end: "10:00" }))).json().data.row;
    expect(again.pendingChange).toMatchObject({ monitored: true, end: "10:00" });
  });

  it.each([
    ["a pending loosening", { monitored: false }, false],
    ["a pending removal", {}, true],
  ])("keeps %s when the row is opened and locked unchanged", async (_n, over, removal) => {
    const { call, create, edit } = await setup();
    const created = await create();
    if (removal) await call("POST", `/timetable-rows/${created.id}/open`);
    const first = removal
      ? (await call("DELETE", `/timetable-rows/${created.id}`)).json().data.row
      : (await edit(created.id, row(over))).json().data.row;
    const pending = first.pendingChange;
    expect(pending).not.toBeNull();
    const again = (await edit(created.id, row())).json().data.row;
    expect(again.pendingChange).toEqual(pending);
  });

  it("loosening a row that is not monitored applies at once", async () => {
    const { create, edit } = await setup();
    const created = await create(row({ monitored: false }));
    const saved = (await edit(created.id, row({ monitored: false, end: "10:00" }))).json().data.row;
    expect(saved).toMatchObject({ end: "10:00", pendingChange: null });
  });
});

describe("tightening applies at once", () => {
  it.each([
    ["monitored turned on", { monitored: false }, { monitored: true }, "monitored", true],
    ["widened at the end", {}, { end: "12:00" }, "end", "12:00"],
    ["widened at the start", {}, { start: "08:00" }, "start", "08:00"],
    [
      "a day added",
      {},
      { repeatDays: ["monday", "wednesday", "friday"] },
      "repeatDays",
      ["monday", "wednesday", "friday"],
    ],
  ])("%s", async (_n, before, over, field, expected) => {
    const { create, edit } = await setup();
    const created = await create(row(before));
    const saved = (await edit(created.id, row(over))).json().data.row;
    expect(saved[field]).toEqual(expected);
    expect(saved.pendingChange).toBeNull();
  });

  it("a new block applies at once", async () => {
    const { create, day } = await setup();
    await create();
    expect((await day("2026-11-25")).blocks[0].monitored).toBe(true);
  });
});
