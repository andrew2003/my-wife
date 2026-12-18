import { describe, expect, it } from "vitest";
import { createUserSettingsReaders } from "../src/user-settings";

const reader = (values: Record<string, unknown>, status = 200) =>
  createUserSettingsReaders({
    identityUrl: () => "http://identity",
    fetchFn: (async () =>
      new Response(JSON.stringify({ ok: status === 200, data: { values } }), {
        status,
      })) as never,
  });

describe("readCycleSettings", () => {
  it.each([
    [
      "the user's values",
      { "budget.cycle_weeks": 6, "calendar.time_zone": "Asia/Tokyo" },
      6,
      "Asia/Tokyo",
    ],
    ["the registry defaults for missing values", {}, 4, "Asia/Ho_Chi_Minh"],
    ["the default for an invalid value", { "budget.cycle_weeks": -1 }, 4, "Asia/Ho_Chi_Minh"],
  ])("reads %s", async (_name, values, cycleWeeks, timeZone) => {
    expect(await reader(values).readCycleSettings("u1")).toEqual({ cycleWeeks, timeZone });
  });

  it("throws when identity is unavailable instead of using defaults", async () => {
    await expect(reader({}, 503).readCycleSettings("u1")).rejects.toThrow();
  });
});
