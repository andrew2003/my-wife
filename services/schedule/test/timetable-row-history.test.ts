import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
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
  const create = (over: object = {}) => call("POST", "/timetable-rows", { ...input, ...over });
  const remove = async (id: string) => {
    await call("POST", `/timetable-rows/${id}/open`);
    return call("DELETE", `/timetable-rows/${id}`);
  };
  /** The day as the week tab reads it: outcome and blocks, without the editing state of a row. */
  const day = async (date: string) => {
    const [d] = (await call("GET", `/timetable-rows/days?from=${date}&to=${date}`)).json().data
      .days;
    return {
      outcome: d.outcome,
      blocks: d.blocks.map(
        ({ locked: _l, pendingChange: _p, ...block }: Record<string, unknown>) => block,
      ),
    };
  };
  return { call, create, remove, day, setNow: (d: string) => (at = new Date(d)) };
}

const idOf = (res: { json(): { data: { row: { id: string } } } }) => res.json().data.row.id;

describe("creating a row in the slot of a due removal", () => {
  it("is accepted when no other call has run since the week start", async () => {
    const { create, remove, setNow, call } = await setup();
    await remove(idOf(await create()));
    setNow("2026-11-30T08:00:00Z");
    const res = await create({ name: "Reading" });
    expect(res.statusCode).toBe(201);
    const rows = (await call("GET", "/timetable-rows")).json().data.rows;
    expect(rows.map((r: { name: string }) => r.name)).toEqual(["Reading"]);
  });

  it("is rejected while the removal still waits", async () => {
    const { create, remove, setNow } = await setup();
    await remove(idOf(await create()));
    setNow("2026-11-29T08:00:00Z");
    expect((await create({ name: "Reading" })).statusCode).toBe(422);
  });
});

describe("past days of a deleted row", () => {
  it.each([
    // monitored, the day of the later read, the past date
    [false, "2026-11-25", "2026-11-23"],
    [false, "2026-12-09", "2026-11-23"],
    [true, "2026-11-30", "2026-11-25"],
    [true, "2026-12-09", "2026-11-23"],
  ])("keep blocks and outcome (monitored %s, read on %s, %s)", async (monitored, readOn, past) => {
    const { create, remove, setNow, day, call } = await setup();
    setNow("2026-11-23T08:00:00Z");
    const id = idOf(await create({ monitored }));
    setNow(`${readOn}T08:00:00Z`);
    const before = await day(past);
    expect(before.blocks).toHaveLength(1);
    setNow("2026-11-25T08:00:00Z");
    await remove(id);
    setNow(`${readOn}T08:00:00Z`);
    await call("GET", "/timetable-rows");
    expect(await day(past)).toEqual(before);
  });

  it.each([
    [false, "2026-11-25"],
    [true, "2026-11-30"],
  ])("drop it from the removal date on (monitored %s)", async (monitored, from) => {
    const { create, remove, setNow, day, call } = await setup();
    await remove(idOf(await create({ monitored })));
    setNow("2026-12-09T08:00:00Z");
    await call("GET", "/timetable-rows");
    expect((await day(from)).blocks).toEqual([]);
    expect((await day("2026-12-07")).blocks).toEqual([]);
  });

  it("do not gain the rows later created in the same slot", async () => {
    const { create, remove, setNow, day } = await setup();
    setNow("2026-11-23T08:00:00Z");
    const first = idOf(await create());
    const before = await day("2026-11-23");
    await remove(first);
    setNow("2026-11-30T08:00:00Z");
    const second = idOf(await create({ name: "Reading", monitored: false }));
    expect((await day("2026-11-23")).blocks).toEqual(before.blocks);
    expect((await day("2026-11-30")).blocks).toMatchObject([{ name: "Reading" }]);
    // Removing the replacement too leaves each period with the row it had.
    setNow("2026-12-09T08:00:00Z");
    await remove(second);
    expect((await day("2026-11-23")).blocks).toMatchObject([{ name: "Deep work" }]);
    expect((await day("2026-12-07")).blocks).toMatchObject([{ name: "Reading" }]);
    expect((await day("2026-12-09")).blocks).toEqual([]);
  });

  it("cannot be opened or listed again", async () => {
    const { create, remove, call } = await setup();
    const id = idOf(await create({ monitored: false }));
    await remove(id);
    expect((await call("GET", "/timetable-rows")).json().data.rows).toEqual([]);
    expect((await call("POST", `/timetable-rows/${id}/open`)).statusCode).toBe(404);
  });
});
