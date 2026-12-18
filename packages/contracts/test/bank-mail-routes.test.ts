import { describe, expect, it } from "vitest";
import {
  BANK_MAIL_TEST_MEMO_MAX,
  BankMailSettingResponseSchema,
  BankMailSettingSchema,
  SaveBankMailSettingRequestSchema,
} from "../src";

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

  it("carries the signature result and the read time of a read check (ADR 0081)", () => {
    const setting = {
      bankAccountId: "acc-1",
      bankBin: "970400",
      senderKey: "bank",
      senderAddress: "a@bank.test",
      bankAccountHint: "1234",
      expectMail: true,
      testState: "read",
      testStartedAt: "2026-11-26T04:00:00.000Z",
    };
    const read = { ...setting, dkimVerified: true, testReadAt: "2026-11-26T04:01:00.000Z" };
    expect(BankMailSettingSchema.parse(read)).toEqual(read);
    expect(BankMailSettingSchema.parse(setting)).toEqual(setting);
    expect(BankMailSettingSchema.safeParse({ ...read, dkimVerified: false }).success).toBe(false);
    expect(BankMailSettingSchema.safeParse({ ...read, testReadAt: "today" }).success).toBe(false);
  });

  it("carries the bounded memo of the test mail (ADR 0088)", () => {
    const setting = {
      bankAccountId: "acc-1",
      bankBin: "970400",
      senderKey: "bank",
      senderAddress: "a@bank.test",
      bankAccountHint: "1234",
      expectMail: true,
      testState: "read",
    };
    const parse = (testReadMemo: unknown) =>
      BankMailSettingSchema.safeParse({ ...setting, testReadMemo });
    expect(parse("MW AU").data).toMatchObject({ testReadMemo: "MW AU" });
    expect(parse("x".repeat(BANK_MAIL_TEST_MEMO_MAX)).success).toBe(true);
    expect(parse("x".repeat(BANK_MAIL_TEST_MEMO_MAX + 1)).success).toBe(false);
    expect(parse("").success).toBe(false);
  });
});
