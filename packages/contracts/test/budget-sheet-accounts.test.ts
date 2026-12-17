import { describe, expect, it } from "vitest";
import { BudgetSheetAccountRowSchema } from "../src";

const row = {
  entityId: "a1",
  cells: [{ field: "name", value: "Daily", editable: false }],
  categories: [{ id: "c1", name: "Food" }],
  cycleAmountVnd: 1_500_000,
};

describe("budget sheet account row (ADR 0080)", () => {
  it("accepts a row with and without categories", () => {
    expect(BudgetSheetAccountRowSchema.parse(row)).toEqual(row);
    const empty = { ...row, categories: [], cycleAmountVnd: 0 };
    expect(BudgetSheetAccountRowSchema.parse(empty)).toEqual(empty);
  });

  it.each([
    { name: "a fractional amount", change: { cycleAmountVnd: 1.5 } },
    { name: "a negative amount", change: { cycleAmountVnd: -1 } },
    { name: "a missing amount", change: { cycleAmountVnd: undefined } },
    { name: "a missing category list", change: { categories: undefined } },
    { name: "a category without a name", change: { categories: [{ id: "c1" }] } },
  ])("rejects $name", ({ change }) => {
    expect(BudgetSheetAccountRowSchema.safeParse({ ...row, ...change }).success).toBe(false);
  });
});
