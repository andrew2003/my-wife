import { describe, expect, it } from "vitest";
import {
  BudgetSheetCategoryRowSchema,
  BudgetSheetCellEditResponseSchema,
  CellEditResponseSchema,
  BudgetSheetResponseSchema,
  CategoryWriteRequestSchema,
  CategoryWriteResponseSchema,
  CycleWriteRequestSchema,
  CycleWriteResponseSchema,
  PlanChecksResponseSchema,
} from "../src";

const cycle = {
  id: "c1",
  state: "running",
  firstDay: "2026-11-16",
  lastDay: "2026-12-13",
  weeks: 4,
  weekIndex: 2,
  totalVnd: 10_000_000,
  weekSplit: "even",
  weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
};
const row = {
  entityId: "cat-1",
  cells: [
    { field: "name", value: "Food", editable: true },
    { field: "shortCode", value: "AU", editable: false },
    { field: "priority", value: "need", editable: false },
    { field: "kind", value: "variable", editable: false },
    { field: "cycleLimitVnd", value: 3_200_000, editable: true },
    { field: "bankAccountId", value: "acc-1", editable: false },
    { field: "account", value: "Spending account", editable: false },
  ],
};
const sheet = {
  cycle,
  readOnly: false,
  fixedCostsNote: null,
  tabs: { categories: [row] },
};

describe("budget sheet response (ADR 0099)", () => {
  it("accepts the cycle section and one category row", () => {
    expect(BudgetSheetResponseSchema.parse({ ok: true, data: sheet }).ok).toBe(true);
    expect(BudgetSheetCategoryRowSchema.safeParse(row).success).toBe(true);
  });

  it.each([
    { name: "a fractional total", change: { totalVnd: 1.5 } },
    { name: "an unknown split mode", change: { weekSplit: "random" } },
    { name: "a zero week count", change: { weeks: 0 } },
    { name: "a week index below 1", change: { weekIndex: 0 } },
    { name: "a negative week limit", change: { weekLimitsVnd: [-1] } },
  ])("rejects $name in the cycle section", ({ change }) => {
    const bad = { ...sheet, cycle: { ...cycle, ...change } };
    expect(BudgetSheetResponseSchema.safeParse({ ok: true, data: bad }).success).toBe(false);
  });

  it("allows a null week index and a plan that does not exist yet", () => {
    const next = { ...cycle, state: "draft", weekIndex: null, totalVnd: 0, weekLimitsVnd: [] };
    const body = { ok: true, data: { ...sheet, cycle: next } };
    expect(BudgetSheetResponseSchema.safeParse(body).success).toBe(true);
  });
});

describe("cycle and category writes (B-26, B-27)", () => {
  it("accepts each cycle write and a capped response", () => {
    for (const body of [
      { field: "totalVnd", value: 9_000_000 },
      { field: "weekSplit", value: "manual" },
      { field: "weekLimitVnd", weekIndex: 2, value: 3_000_000 },
      { field: "moveRest", weekIndex: 4 },
    ]) {
      expect(CycleWriteRequestSchema.safeParse(body).success).toBe(true);
    }
    const data = { stored: 2_000_000, capped: true, requested: 3_000_000, cycle };
    const capped = { ok: true, data };
    expect(CycleWriteResponseSchema.parse(capped)).toEqual(capped);
  });

  it("rejects a week limit write without a week", () => {
    const body = { field: "weekLimitVnd", value: 1 };
    expect(CycleWriteRequestSchema.safeParse(body).success).toBe(false);
  });

  it("accepts category writes and a capped response", () => {
    for (const body of [
      { action: "set", entityId: "cat-1", field: "cycleLimitVnd", value: 3_000_000 },
      { action: "add" },
      { action: "delete", entityId: "cat-1" },
      { action: "spreadRemaining" },
    ]) {
      expect(CategoryWriteRequestSchema.safeParse(body).success).toBe(true);
    }
    const data = { stored: 3_000_000, capped: true, requested: 4_000_000, rows: [row] };
    const capped = { ok: true, data };
    expect(CategoryWriteResponseSchema.parse(capped)).toEqual(capped);
  });

  it("rejects a set without an entity", () => {
    const body = { action: "set", field: "name", value: "x" };
    expect(CategoryWriteRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("plan checks response (B-79)", () => {
  const problem = {
    code: "category_without_account",
    messageKey: "budget.plan_check.category_without_account",
    params: { name: "Food" },
    link: { tab: "categories", entityId: "cat-1", field: "bankAccountId" },
  };

  it.each(["cycle", "categories", "accounts", "rules"])("accepts a link to the %s tab", (tab) => {
    const body = {
      ok: true,
      data: { ok: false, problems: [{ ...problem, link: { ...problem.link, tab } }] },
    };
    expect(PlanChecksResponseSchema.parse(body)).toEqual(body);
  });

  it("accepts a plan with one problem", () => {
    const body = { ok: true, data: { ok: false, problems: [problem] } };
    expect(PlanChecksResponseSchema.parse(body)).toEqual(body);
  });

  it("rejects an unknown tab", () => {
    const bad = { ...problem, link: { ...problem.link, tab: "x" } };
    const body = { ok: true, data: { ok: false, problems: [bad] } };
    expect(PlanChecksResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe("cell edit response (ADR 0099)", () => {
  it("accepts the old shape and a capped write", () => {
    const old = {
      ok: true,
      data: { status: "rejected", reason: "locked_cell", offer: "next_cycle" },
    };
    expect(CellEditResponseSchema.safeParse(old).success).toBe(true);
    expect(BudgetSheetCellEditResponseSchema.safeParse(old).success).toBe(true);
    const capped = {
      ok: true,
      data: { status: "applied", stored: 3_000_000, capped: true, requested: 4_000_000 },
    };
    expect(BudgetSheetCellEditResponseSchema.parse(capped)).toEqual(capped);
  });
});
