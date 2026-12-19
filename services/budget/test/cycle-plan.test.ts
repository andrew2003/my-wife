import { describe, expect, it } from "vitest";
import {
  buildWeekLimits,
  capManualWeekLimit,
  deriveCategoryWeeklyLimits,
  weeklyLimitsForRecord,
  type CyclePlan,
} from "../src/cycle-plan";

const weekLimitCases = [
  {
    name: "even split of a round total",
    input: { totalVnd: 10_000_000, weeks: 4, roundingVnd: 1000, weekSplit: "even" as const },
    expected: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
  },
  {
    name: "even split puts the remainder in the last week",
    input: { totalVnd: 1_000_500, weeks: 3, roundingVnd: 1000, weekSplit: "even" as const },
    expected: [333_000, 333_000, 334_500],
  },
  {
    name: "even split ignores hand-entered limits",
    input: {
      totalVnd: 900,
      weeks: 3,
      roundingVnd: 1,
      weekSplit: "even" as const,
      manualLimitsVnd: [1, 1, 1],
    },
    expected: [300, 300, 300],
  },
  {
    name: "manual limits are kept as entered",
    input: {
      totalVnd: 10_000_000,
      weeks: 4,
      roundingVnd: 1000,
      weekSplit: "manual" as const,
      manualLimitsVnd: [4_000_000, 3_000_000, 2_000_000, 1_000_000],
    },
    expected: [4_000_000, 3_000_000, 2_000_000, 1_000_000],
  },
];

describe("buildWeekLimits", () => {
  it.each(weekLimitCases)("$name", ({ input, expected }) => {
    const limits = buildWeekLimits(input);
    expect(limits).toEqual(expected);
    expect(limits.reduce((a, b) => a + b, 0)).toBe(input.totalVnd);
  });

  it.each([
    { name: "manual without limits", manualLimitsVnd: undefined },
    { name: "manual with the wrong week count", manualLimitsVnd: [5_000_000, 5_000_000] },
    { name: "manual above the total", manualLimitsVnd: [5_000_000, 5_000_000, 1, 0] },
    { name: "manual below the total", manualLimitsVnd: [1, 1, 1, 1] },
    { name: "manual with a negative week", manualLimitsVnd: [-1, 5_000_000, 5_000_001, 0] },
    {
      name: "manual with a fractional week",
      manualLimitsVnd: [2_500_000.5, 2_500_000, 2_500_000, 2_500_000],
    },
  ])("rejects $name", ({ manualLimitsVnd }) => {
    expect(() =>
      buildWeekLimits({
        totalVnd: 10_000_000,
        weeks: 4,
        roundingVnd: 1000,
        weekSplit: "manual",
        manualLimitsVnd,
      }),
    ).toThrow(RangeError);
  });

  it("rejects a negative total", () => {
    expect(() =>
      buildWeekLimits({ totalVnd: -1, weeks: 4, roundingVnd: 1000, weekSplit: "even" }),
    ).toThrow(RangeError);
  });
});

// Cap = total minus all other weeks, later ones included (#1325, BudgetSheet artboard).
describe("capManualWeekLimit", () => {
  it.each([
    { name: "within what is left", entered: 3_000_000, others: [4_000_000], expected: 3_000_000 },
    { name: "above what is left", entered: 7_000_000, others: [4_000_000], expected: 6_000_000 },
    { name: "first week above total", entered: 12_000_000, others: [], expected: 10_000_000 },
    {
      name: "the other three weeks all count",
      entered: 9_000_000,
      others: [1_000_000, 2_000_000, 3_000_000],
      expected: 4_000_000,
    },
    { name: "nothing left", entered: 5, others: [10_000_000], expected: 0 },
    { name: "others above the total", entered: 5, others: [8_000_000, 3_000_000], expected: 0 },
    { name: "negative entry", entered: -5, others: [], expected: 0 },
  ])("$name", ({ entered, others, expected }) => {
    expect(
      capManualWeekLimit({ totalVnd: 10_000_000, otherLimitsVnd: others, enteredVnd: entered }),
    ).toBe(expected);
  });
});

const evenPlan = (totalVnd: number, weeks: number): CyclePlan => ({
  totalVnd,
  weekSplit: "even",
  weekLimitsVnd: buildWeekLimits({ totalVnd, weeks, roundingVnd: 1, weekSplit: "even" }),
});

const derivedCases = [
  {
    name: "even split: cycle limit over the weeks (spec example)",
    cycleLimitVnd: 4_000_000,
    plan: evenPlan(16_000_000, 4),
    roundingVnd: 1000,
    expected: [1_000_000, 1_000_000, 1_000_000, 1_000_000],
  },
  {
    name: "even split: remainder in the last week (spec example)",
    cycleLimitVnd: 1_000_500,
    plan: evenPlan(10_000_000, 3),
    roundingVnd: 1000,
    expected: [333_000, 333_000, 334_500],
  },
  {
    name: "manual split: share of the cycle total, 40/30/20/10 percent",
    cycleLimitVnd: 2_000_000,
    plan: {
      totalVnd: 10_000_000,
      weekSplit: "manual" as const,
      weekLimitsVnd: [4_000_000, 3_000_000, 2_000_000, 1_000_000],
    },
    roundingVnd: 1000,
    expected: [800_000, 600_000, 400_000, 200_000],
  },
  {
    name: "manual split: rounds down, last week takes the remainder",
    cycleLimitVnd: 1_000_000,
    plan: {
      totalVnd: 3_000_000,
      weekSplit: "manual" as const,
      weekLimitsVnd: [1_000_000, 1_000_000, 1_000_000],
    },
    roundingVnd: 1000,
    expected: [333_000, 333_000, 334_000],
  },
  {
    name: "manual split: a week with no budget gets zero",
    cycleLimitVnd: 1_000_000,
    plan: {
      totalVnd: 4_000_000,
      weekSplit: "manual" as const,
      weekLimitsVnd: [0, 2_000_000, 2_000_000, 0],
    },
    roundingVnd: 1000,
    expected: [0, 500_000, 500_000, 0],
  },
  {
    name: "manual split: last week with no share still balances the sum",
    cycleLimitVnd: 1_000,
    plan: {
      totalVnd: 3_000,
      weekSplit: "manual" as const,
      weekLimitsVnd: [1_000, 2_000, 0],
    },
    roundingVnd: 1000,
    expected: [0, 0, 1_000],
  },
  {
    name: "manual split: large amounts stay exact",
    cycleLimitVnd: 9_000_000_000_000,
    plan: {
      totalVnd: 9_000_000_000_000,
      weekSplit: "manual" as const,
      weekLimitsVnd: [3_000_000_000_001, 2_999_999_999_999, 1_500_000_000_000, 1_500_000_000_000],
    },
    roundingVnd: 1,
    expected: [3_000_000_000_001, 2_999_999_999_999, 1_500_000_000_000, 1_500_000_000_000],
  },
  {
    name: "zero cycle limit",
    cycleLimitVnd: 0,
    plan: evenPlan(10_000_000, 4),
    roundingVnd: 1000,
    expected: [0, 0, 0, 0],
  },
  {
    name: "zero cycle total falls back to the even split",
    cycleLimitVnd: 1_000,
    plan: { totalVnd: 0, weekSplit: "manual" as const, weekLimitsVnd: [0, 0] },
    roundingVnd: 500,
    expected: [500, 500],
  },
];

describe("deriveCategoryWeeklyLimits", () => {
  it.each(derivedCases)("$name", ({ cycleLimitVnd, plan, roundingVnd, expected }) => {
    const limits = deriveCategoryWeeklyLimits({ cycleLimitVnd, plan, roundingVnd });
    expect(limits).toEqual(expected);
    expect(limits.reduce((a, b) => a + b, 0)).toBe(cycleLimitVnd);
  });
});

describe("weeklyLimitsForRecord", () => {
  it("splits evenly when the record has no plan", () => {
    expect(weeklyLimitsForRecord({ cycle: { weeks: 3 } }, 1_000_500, 1000)).toEqual([
      333_000, 333_000, 334_500,
    ]);
  });

  it("uses the stored manual plan", () => {
    const plan: CyclePlan = {
      totalVnd: 10_000_000,
      weekSplit: "manual",
      weekLimitsVnd: [4_000_000, 3_000_000, 2_000_000, 1_000_000],
    };
    expect(weeklyLimitsForRecord({ cycle: { weeks: 4 }, plan }, 2_000_000, 1000)).toEqual([
      800_000, 600_000, 400_000, 200_000,
    ]);
  });
});
