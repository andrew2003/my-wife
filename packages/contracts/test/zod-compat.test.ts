import { describe, expect, it } from "vitest";
import {
  ClassifyRuleChangeRequestSchema,
  FaultSummarySchema,
  GetSettingsResponseSchema,
  UpdateSettingRequestSchema,
} from "../src";

/** Wire behaviour the zod 4 upgrade (ADR 0141) must keep. */
describe("behaviour kept across the zod upgrade", () => {
  it("accepts settings values for only some registry keys", () => {
    const body = { ok: true, data: { values: { "budget.cycle_weeks": 4 } } };
    expect(GetSettingsResponseSchema.parse(body)).toEqual(body);
  });

  it("accepts a reason quota for only some fault types", () => {
    expect(FaultSummarySchema.shape.reasonQuotaLeft.parse({ late_start: 1 })).toEqual({
      late_start: 1,
    });
  });

  it("accepts a setting update and a rule change without the unknown-typed values", () => {
    const update = { key: "budget.cycle_weeks" };
    expect(UpdateSettingRequestSchema.parse(update)).toEqual(update);
    expect(ClassifyRuleChangeRequestSchema.parse(update)).toEqual(update);
  });
});
