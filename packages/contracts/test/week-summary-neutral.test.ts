/** MW-644 (#1497): a week summary says whether the week is neutral (ADR 0154). */
import { describe, expect, it } from "vitest";
import { WeekSummarySchema } from "../src/index";

const week = {
  cycleId: "c1",
  cycleSequence: 1,
  weekIndex: 1,
  firstDay: "2026-03-02",
  plannedVnd: 500_000,
  spentVnd: 100_000,
  overLimitVnd: 0,
  penaltyVnd: 0,
  faultPoints: 0,
  faultPenaltyVnd: 0,
  categories: [],
};

describe("WeekSummarySchema.neutral", () => {
  it.each([true, false])("keeps neutral %s", (neutral) => {
    expect(WeekSummarySchema.parse({ ...week, neutral }).neutral).toBe(neutral);
  });

  it("is optional, so a summary without it still parses", () => {
    expect(WeekSummarySchema.parse(week).neutral).toBeUndefined();
  });

  it("is a boolean", () => {
    expect(WeekSummarySchema.safeParse({ ...week, neutral: "yes" }).success).toBe(false);
  });
});
