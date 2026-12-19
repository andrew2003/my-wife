import { describe, expect, it } from "vitest";
import { BudgetFundingResponseSchema } from "../src/index";

const cycle = {
  id: "c2",
  sequence: 2,
  weeks: 4,
  firstDay: "2026-12-14",
  state: "draft",
  openedAt: null,
  closedAt: null,
  commitmentId: null,
};
const row = {
  bankAccountId: "a1",
  name: "Spending",
  code: "CT",
  requiredVnd: 7_600_000,
  memo: "MW-F-C02-CT",
  funded: false,
};
const answer = (accounts: unknown[]) => ({ ok: true, data: { cycle, accounts } });

describe("GET /budget/funding response", () => {
  it.each([
    ["a row without a QR", row, true],
    ["a row with a QR", { ...row, qrPayload: "000201" }, true],
    ["a fractional amount", { ...row, requiredVnd: 0.5 }, false],
    ["a negative amount", { ...row, requiredVnd: -1 }, false],
    ["an empty memo", { ...row, memo: "" }, false],
    ["no funded flag", { ...row, funded: undefined }, false],
  ])("%s", (_name, account, valid) => {
    expect(BudgetFundingResponseSchema.safeParse(answer([account])).success).toBe(valid);
  });

  it("accepts an error answer", () => {
    const error = { ok: false, error: { code: "budget.no_next_draft" } };
    expect(BudgetFundingResponseSchema.safeParse(error).success).toBe(true);
  });
});
