import { describe, expect, it } from "vitest";
import { BankMailSettingResponseSchema, SaveBankMailSettingRequestSchema } from "../src";

describe("bank-mail settings contract (ADR 0079)", () => {
  it("takes the sender address and expects mail unless told otherwise", () => {
    expect(SaveBankMailSettingRequestSchema.parse({ senderAddress: " a@bank.test " })).toEqual({
      senderAddress: "a@bank.test",
      expectMail: true,
    });
    expect(SaveBankMailSettingRequestSchema.safeParse({ senderAddress: " " }).success).toBe(false);
  });

  it("allows only a four-digit hint and known test states", () => {
    const setting = {
      bankAccountId: "acc-1",
      bankBin: "970400",
      senderKey: "bank",
      senderAddress: "a@bank.test",
      bankAccountHint: "1234",
      expectMail: true,
      testState: "waiting",
      testStartedAt: "2026-11-26T04:00:00.000Z",
    };
    const ok = (data: unknown) =>
      BankMailSettingResponseSchema.safeParse({ ok: true, data }).success;
    expect(ok(setting)).toBe(true);
    expect(ok({ ...setting, bankAccountHint: "9990000101" })).toBe(false);
    expect(ok({ ...setting, testState: "done" })).toBe(false);
  });
});
