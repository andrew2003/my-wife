import { describe, expect, it } from "vitest";
import {
  ACCOUNT_CODE_PATTERN,
  BankAccountListResponseSchema,
  BankAccountResponseSchema,
  CreateBankAccountRequestSchema,
  DeleteBankAccountResponseSchema,
  UNASSIGNED_ACCOUNT_ID,
  UpdateBankAccountRequestSchema,
} from "../src";

const request = {
  kind: "spending",
  name: "Daily",
  code: "CT",
  bankBin: "970400",
  accountNumber: "1234567890",
  holderName: "NGUYEN VAN A",
  mailSender: "alerts@bank.example",
  mailSubjectKeyword: "Balance",
};

describe("bank account route schemas (ADR 0076)", () => {
  it("accepts a complete create request and an edit without a new number", () => {
    expect(CreateBankAccountRequestSchema.parse(request)).toEqual(request);
    const { accountNumber: _omit, ...edit } = request;
    expect(CreateBankAccountRequestSchema.safeParse(edit).success).toBe(false);
    expect(UpdateBankAccountRequestSchema.parse(edit)).toEqual(edit);
  });

  it.each([
    ["kind", "cash"],
    ["name", "  "],
    ["code", ""],
    ["bankBin", "97040"],
    ["accountNumber", "12345"],
    ["accountNumber", "12345 6789"],
    ["accountNumber", "1".repeat(20)],
    ["holderName", ""],
    ["mailSender", ""],
    ["mailSubjectKeyword", " "],
  ])("refuses %s = %j", (field, value) => {
    const parsed = CreateBankAccountRequestSchema.safeParse({ ...request, [field]: value });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path[0]).toBe(field);
  });

  it.each([
    ["CT", true],
    ["abcd", true],
    ["C", false],
    ["ABCDE", false],
    ["C1", false],
  ])("account code %s is 2 to 4 letters: %s", (code, ok) => {
    expect(ACCOUNT_CODE_PATTERN.test(code)).toBe(ok);
  });

  it("never carries the full number in a response", () => {
    const { accountNumber: _omit, ...rest } = request;
    const account = {
      ...rest,
      id: "a1",
      emailNotificationsConfirmed: false,
      accountNumberMasked: "******7890",
    };
    const parsed = BankAccountResponseSchema.parse({
      ok: true,
      data: { account: { ...account, accountNumber: "1234567890" } },
    });
    expect(JSON.stringify(parsed)).not.toContain("1234567890");
    expect(BankAccountListResponseSchema.safeParse({ ok: true, data: { accounts: [account] } }).success).toBe(true);
    expect(DeleteBankAccountResponseSchema.safeParse({ ok: true, data: { accountId: "a1" } }).success).toBe(true);
    expect(UNASSIGNED_ACCOUNT_ID).toBe("unassigned");
  });
});
