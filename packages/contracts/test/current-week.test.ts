import { describe, expect, it } from "vitest";
import { CurrentWeekResponseSchema } from "../src";

describe("CurrentWeekResponseSchema", () => {
  it("accepts the open week", () => {
    const body = {
      ok: true,
      data: { week: { id: "w1", firstDay: "2026-11-23", state: "active" } },
    };
    expect(CurrentWeekResponseSchema.safeParse(body).success).toBe(true);
  });

  it("accepts the common error shape", () => {
    const body = { ok: false, error: { code: "schedule.week_not_found" } };
    expect(CurrentWeekResponseSchema.safeParse(body).success).toBe(true);
  });

  it("rejects a week with an unknown state", () => {
    const body = { ok: true, data: { week: { id: "w1", firstDay: "2026-11-23", state: "x" } } };
    expect(CurrentWeekResponseSchema.safeParse(body).success).toBe(false);
  });
});
