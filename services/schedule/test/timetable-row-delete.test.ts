import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  DayTimetableResponseSchema,
  DeleteTimetableRowResponseSchema,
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
  const create = async (over: object = {}) =>
    (await call("POST", "/timetable-rows", { ...input, ...over })).json().data.row.id as string;
  const open = (id: string) => call("POST", `/timetable-rows/${id}/open`);
  const rows = async () => (await call("GET", "/timetable-rows")).json().data.rows;
  const blocks = async (date: string) =>
    (await call("GET", `/timetable-rows/day/${date}`)).json().data.blocks;
  return { app, call, create, open, rows, blocks, setNow: (d: string) => (at = new Date(d)) };
}

type Parser = { safeParse(value: unknown): { success: boolean; error?: { message: string } } };
const valid = (schema: Parser, res: { json(): unknown }) => {
  const parsed = schema.safeParse(res.json());
  expect(parsed.error?.message).toBeUndefined();
};

describe("DELETE /timetable-rows/:id on an open unmonitored row", () => {
  it("removes it at once", async () => {
    const { call, create, open, rows, blocks } = await setup();
    const id = await create({ monitored: false });
    await open(id);
    const res = await call("DELETE", `/timetable-rows/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { row: null } });
    valid(DeleteTimetableRowResponseSchema, res);
    expect(await rows()).toEqual([]);
    expect(await blocks("2026-11-25")).toEqual([]);
  });
});

describe("DELETE /timetable-rows/:id on an open monitored row", () => {
  async function removed() {
    const ctx = await setup();
    const id = await ctx.create();
    await ctx.open(id);
    const res = await ctx.call("DELETE", `/timetable-rows/${id}`);
    return { ...ctx, id, res };
  }

  it("waits as a pending change until the next week start", async () => {
    const { res, rows, blocks, call } = await removed();
    expect(res.statusCode).toBe(200);
    valid(DeleteTimetableRowResponseSchema, res);
    expect(res.json().data.row).toMatchObject({
      monitored: true,
      locked: true,
      pendingChange: { removal: true, effectiveDate: "2026-11-30" },
    });
    expect(await rows()).toHaveLength(1);
    valid(TimetableRowsResponseSchema, await call("GET", "/timetable-rows"));
    expect(await blocks("2026-11-25")).toHaveLength(1);
    valid(DayTimetableResponseSchema, await call("GET", "/timetable-rows/day/2026-11-25"));
    // Days from the next week start no longer show it.
    expect(await blocks("2026-11-30")).toEqual([]);
  });

  it("is gone once the next week starts", async () => {
    const { rows, setNow, call, id } = await removed();
    setNow("2026-11-30T08:00:00Z");
    expect(await rows()).toEqual([]);
    expect((await call("DELETE", `/timetable-rows/${id}`)).statusCode).toBe(404);
  });

  it("can be cancelled", async () => {
    const { call, id, rows, blocks, setNow } = await removed();
    const res = await call("POST", `/timetable-rows/${id}/cancel-pending`);
    expect(res.statusCode).toBe(200);
    valid(TimetableRowResponseSchema, res);
    expect(res.json().data.row.pendingChange).toBeNull();
    setNow("2026-11-30T08:00:00Z");
    expect(await rows()).toHaveLength(1);
    expect(await blocks("2026-11-30")).toHaveLength(1);
  });
});

describe("DELETE /timetable-rows/:id refusals", () => {
  it.each([true, false])("answers 409 for a locked row (monitored %s)", async (monitored) => {
    const { call, create, rows } = await setup();
    const id = await create({ monitored });
    const res = await call("DELETE", `/timetable-rows/${id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("schedule.row_locked");
    valid(DeleteTimetableRowResponseSchema, res);
    expect(await rows()).toHaveLength(1);
  });

  it("answers 404 for an unknown row and for another user's row", async () => {
    const { app, call, create, open, rows } = await setup();
    expect((await call("DELETE", "/timetable-rows/nope")).statusCode).toBe(404);
    const id = await create();
    await open(id);
    const other = await app.inject({
      method: "DELETE",
      url: `/timetable-rows/${id}`,
      headers: { "x-user-id": "u2" },
    });
    expect(other.statusCode).toBe(404);
    expect(await rows()).toHaveLength(1);
  });

  it("answers 401 without a user header", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "DELETE", url: "/timetable-rows/x" });
    expect(res.statusCode).toBe(401);
  });
});
