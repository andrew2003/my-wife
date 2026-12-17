import { describe, expect, it } from "vitest";
import { BankAccountSchema, BANKS } from "../src";

/** The reserved BIN of sample and demo accounts (ADR 0029). */
const SAMPLE_BIN = "970400";

// Checked against https://api.vietqr.io/v2/banks on 2026-12-17 (ADR 0075).
const EXPECTED = [
  ["Vietcombank", "970436"],
  ["VietinBank", "970415"],
  ["BIDV", "970418"],
  ["Agribank", "970405"],
  ["Techcombank", "970407"],
  ["MB Bank", "970422"],
  ["ACB", "970416"],
  ["VPBank", "970432"],
  ["TPBank", "970423"],
  ["Sacombank", "970403"],
  ["HDBank", "970437"],
  ["VIB", "970441"],
  ["SHB", "970443"],
  ["OCB", "970448"],
  ["MSB", "970426"],
] as const;

describe("bank list", () => {
  it("holds exactly the 15 banks, in order, with their NAPAS BINs", () => {
    expect(BANKS.map((bank) => [bank.name, bank.bin])).toEqual(EXPECTED);
  });

  it("has unique names and unique BINs", () => {
    expect(new Set(BANKS.map((bank) => bank.name)).size).toBe(BANKS.length);
    expect(new Set(BANKS.map((bank) => bank.bin)).size).toBe(BANKS.length);
  });

  it.each(BANKS)("gives $name a BIN a bank account accepts, not the sample one", ({ bin }) => {
    expect(BankAccountSchema.shape.bankBin.safeParse(bin).success).toBe(true);
    expect(bin).not.toBe(SAMPLE_BIN);
  });
});
