import { describe, expect, it } from "vitest";
import { defaultPenaltySavingsUnlock } from "../src/penalty-savings-unlock";

describe("defaultPenaltySavingsUnlock", () => {
  const cases: {
    name: string;
    firstDay: string;
    cycleWeeks: number;
    trialWeeks: number;
    expected: string;
  }[] = [
    {
      name: "defaults: 4-week trial, 4-week cycles",
      firstDay: "2026-03-02",
      cycleWeeks: 4,
      trialWeeks: 4,
      expected: "2026-04-26",
    },
    {
      name: "trial ends inside the second cycle",
      firstDay: "2026-03-02",
      cycleWeeks: 4,
      trialWeeks: 6,
      expected: "2026-05-24",
    },
    {
      name: "short cycles",
      firstDay: "2026-03-02",
      cycleWeeks: 2,
      trialWeeks: 4,
      expected: "2026-04-12",
    },
    {
      name: "trial shorter than the first cycle",
      firstDay: "2026-03-02",
      cycleWeeks: 4,
      trialWeeks: 1,
      expected: "2026-04-26",
    },
    {
      name: "crosses a year end",
      firstDay: "2026-12-14",
      cycleWeeks: 4,
      trialWeeks: 4,
      expected: "2027-02-07",
    },
  ];
  it.each(cases)("$name", ({ firstDay, cycleWeeks, trialWeeks, expected }) => {
    expect(defaultPenaltySavingsUnlock({ firstDay, cycleWeeks, trialWeeks })).toEqual({
      kind: "maturity_date",
      value: expected,
    });
  });
});
