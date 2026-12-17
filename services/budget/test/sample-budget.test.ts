import { describe, expect, it } from "vitest";
import { SETTINGS } from "@my-wife/contracts";
import {
  allocateByRatio,
  buildSampleBudget,
  DEFAULT_SAMPLE_TEMPLATE,
  firstCycleTotalVnd,
} from "../src/sample-budget";

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("allocateByRatio", () => {
  const cases = [
    {
      name: "even split",
      total: 9000,
      ratios: [5000, 3000, 2000],
      unit: 1000,
      expected: [4000, 3000, 2000],
    },
    {
      name: "remainder units go to the largest remainders",
      total: 10000,
      ratios: [3333, 3333, 3334],
      unit: 1000,
      expected: [3000, 3000, 4000],
    },
    { name: "unit of 1 VND", total: 10, ratios: [3333, 3333, 3334], unit: 1, expected: [3, 3, 4] },
    {
      name: "total below one unit goes to the largest ratio",
      total: 600,
      ratios: [2000, 8000],
      unit: 1000,
      expected: [0, 600],
    },
    {
      name: "total not a multiple of the unit",
      total: 10500,
      ratios: [5000, 5000],
      unit: 1000,
      expected: [5500, 5000],
    },
    { name: "zero total", total: 0, ratios: [5000, 5000], unit: 1000, expected: [0, 0] },
    {
      name: "zero ratio gets nothing",
      total: 10000,
      ratios: [10000, 0],
      unit: 1000,
      expected: [10000, 0],
    },
  ];
  it.each(cases)("$name", ({ total, ratios, unit, expected }) => {
    const result = allocateByRatio(total, ratios, unit);
    expect(result).toEqual(expected);
    expect(sum(result)).toBe(total);
  });

  it.each([
    { name: "negative total", total: -1, ratios: [10000], unit: 1000 },
    { name: "fractional total", total: 1.5, ratios: [10000], unit: 1000 },
    { name: "zero unit", total: 1000, ratios: [10000], unit: 0 },
    { name: "ratios not summing to 10000", total: 1000, ratios: [5000], unit: 1000 },
  ])("rejects $name", ({ total, ratios, unit }) => {
    expect(() => allocateByRatio(total, ratios, unit)).toThrow(RangeError);
  });
});

describe("buildSampleBudget", () => {
  it("splits the standard category set by the sample ratios", () => {
    const draft = buildSampleBudget({ totalVnd: 10_000_000, roundingVnd: 1000 });
    expect(draft.categories.map((c) => c.key)).toEqual(DEFAULT_SAMPLE_TEMPLATE.map((c) => c.key));
    expect(draft.categories).toHaveLength(11);
    expect(draft.categories.find((c) => c.key === "food")?.cycleLimitVnd).toBe(2_700_000);
  });

  it.each([10_000_000, 12_345_678, 1, 999, 0, 7_777_777])(
    "limits sum to %i exactly",
    (totalVnd) => {
      const draft = buildSampleBudget({ totalVnd, roundingVnd: 1000 });
      expect(sum(draft.categories.map((c) => c.cycleLimitVnd))).toBe(totalVnd);
    },
  );

  it("honors a custom template and rounding", () => {
    const draft = buildSampleBudget({
      totalVnd: 1_000_000,
      roundingVnd: 10_000,
      template: [
        { ...DEFAULT_SAMPLE_TEMPLATE[0]!, ratioBp: 6000 },
        { ...DEFAULT_SAMPLE_TEMPLATE[1]!, ratioBp: 4000 },
      ],
    });
    expect(draft.categories.map((c) => c.cycleLimitVnd)).toEqual([600_000, 400_000]);
  });

  it("default template is valid: unique non-reserved short codes, ratios sum to 10000", () => {
    const codes = DEFAULT_SAMPLE_TEMPLATE.map((c) => c.shortCode);
    expect(new Set(codes).size).toBe(codes.length);
    for (const reserved of ["DC", "PH", "MW", "F"]) expect(codes).not.toContain(reserved);
    expect(sum(DEFAULT_SAMPLE_TEMPLATE.map((c) => c.ratioBp))).toBe(10_000);
  });
});

describe("firstCycleTotalVnd", () => {
  const fallback = SETTINGS["budget.default_cycle_total_vnd"].default;
  it.each<[string, unknown, unknown, number]>([
    ["answer", 12_000_000, undefined, 12_000_000],
    ["odd answer, kept to the dong", 12_345_678, 9_000_000, 12_345_678],
    ["smallest answer", 1, 9_000_000, 1],
    ["0 means not given", 0, 9_000_000, 9_000_000],
    ["no answer", undefined, 9_000_000, 9_000_000],
    ["no answer, no default read", undefined, undefined, fallback],
    ["negative answer", -5, undefined, fallback],
    ["fractional answer", 1000.5, undefined, fallback],
    ["text answer", "5000000", undefined, fallback],
    ["unsafe integer", 2 ** 53, undefined, fallback],
    ["zero default", 0, 0, fallback],
    ["fractional default", undefined, 1.5, fallback],
  ])("%s", (_name, answer, configured, want) => {
    expect(
      firstCycleTotalVnd({
        "budget.cycle_total_vnd": answer,
        "budget.default_cycle_total_vnd": configured,
      }),
    ).toBe(want);
  });
});
