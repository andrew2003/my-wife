import { describe, expect, it } from "vitest";
import {
  DayBlockSchema,
  DayOffParamsSchema,
  DayOffRequestSchema,
  DaysOffResponseSchema,
  SaveTimetableRowRequestSchema,
  SaveTimetableRowResponseSchema,
  TimetableRowProblemSchema,
  TimetableRowResponseSchema,
  TimetableRowsResponseSchema,
} from "../src";

const input = {
  start: "09:00",
  end: "11:00",
  name: "Deep work",
  type: "task",
  monitored: true,
  repeatDays: ["monday"],
};
const pendingChange = {
  start: "09:00",
  end: "10:00",
  monitored: false,
  repeatDays: ["monday"],
  effectiveFrom: "2026-11-29T17:00:00.000Z",
  effectiveDate: "2026-11-30",
};
const row = {
  id: "r1",
  ...input,
  displayType: "work",
  locked: true,
  pendingChange: null,
};
const invalid = (details: unknown) => ({
  ok: false,
  error: { code: "schedule.row_invalid", details },
});

describe("timetable row schemas", () => {
  it("accepts a row with and without a pending lowering", () => {
    for (const value of [row, { ...row, pendingChange }]) {
      expect(TimetableRowResponseSchema.safeParse({ ok: true, data: { row: value } }).success).toBe(
        true,
      );
    }
    expect(TimetableRowsResponseSchema.safeParse({ ok: true, data: { rows: [row] } }).success).toBe(
      true,
    );
  });

  it.each([
    ["a complete row", input, true],
    ["no name", { ...input, name: " " }, false],
    ["an unknown type", { ...input, type: "break" }, false],
    ["no repeat day", { ...input, repeatDays: [] }, false],
    ["no monitored flag", { ...input, monitored: undefined }, false],
  ])("request: %s", (_name, value, ok) => {
    expect(SaveTimetableRowRequestSchema.safeParse(value).success).toBe(ok);
  });

  it.each(["work", "study", "routine", "rest"])("stores the display type %s", (displayType) => {
    expect(SaveTimetableRowRequestSchema.parse({ ...input, displayType })).toMatchObject({
      displayType,
    });
    expect(
      TimetableRowResponseSchema.safeParse({ ok: true, data: { row: { ...row, displayType } } })
        .success,
    ).toBe(true);
  });

  it("display type is optional in a request, required in a read, and closed", () => {
    const read = (v: unknown) =>
      TimetableRowResponseSchema.safeParse({ ok: true, data: { row: v } }).success;
    expect(SaveTimetableRowRequestSchema.safeParse(input).success).toBe(true);
    expect(SaveTimetableRowRequestSchema.safeParse({ ...input, displayType: "break" }).success).toBe(
      false,
    );
    expect(read({ ...row, displayType: undefined })).toBe(false);
    expect(read({ ...row, displayType: "task" })).toBe(false);
    expect(
      TimetableRowProblemSchema.safeParse({ code: "required", field: "displayType" }).success,
    ).toBe(true);
  });

  it.each([
    ["required", { code: "required", field: "name" }, true],
    ["end_before_start", { code: "end_before_start", field: "end" }, true],
    ["overlap", { code: "overlap", field: "start", day: "monday", otherRowId: "r2" }, true],
    ["overlap without the other row", { code: "overlap", field: "start", day: "monday" }, false],
    ["an unknown code", { code: "other", field: "start" }, false],
  ])("problem: %s", (_name, value, ok) => {
    expect(TimetableRowProblemSchema.safeParse(value).success).toBe(ok);
  });

  it("save response takes the 422 problem list and plain errors, not a broken problem list", () => {
    const ok = (v: unknown) => SaveTimetableRowResponseSchema.safeParse(v).success;
    expect(ok({ ok: true, data: { row } })).toBe(true);
    expect(ok(invalid([{ code: "required", field: "name" }]))).toBe(true);
    expect(ok({ ok: false, error: { code: "schedule.row_locked" } })).toBe(true);
    expect(ok(invalid([{ code: "overlap", field: "start" }]))).toBe(false);
    expect(ok(invalid(undefined))).toBe(false);
  });

  it("day block accepts a pending lowering", () => {
    const occurrence = {
      id: null,
      state: "upcoming",
      startsAt: "2026-11-25T02:00:00.000Z",
      endsAt: "2026-11-25T04:00:00.000Z",
      minutesLate: null,
      routine: null,
    };
    expect(DayBlockSchema.safeParse({ ...row, pendingChange, occurrence }).success).toBe(true);
    expect(
      DayBlockSchema.safeParse({ ...row, displayType: undefined, occurrence }).success,
    ).toBe(false);
  });

  it("days off request and response", () => {
    expect(DayOffRequestSchema.safeParse({ date: "2026-11-30" }).success).toBe(true);
    expect(DayOffRequestSchema.safeParse({ date: "soon" }).success).toBe(false);
    expect(DayOffParamsSchema.safeParse({ date: "2026-11-30" }).success).toBe(true);
    expect(
      DaysOffResponseSchema.safeParse({ ok: true, data: { dates: ["2026-11-30"] } }).success,
    ).toBe(true);
  });
});
