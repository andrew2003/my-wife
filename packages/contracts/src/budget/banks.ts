/** A bank a user can pick for a bank account. */
export interface Bank {
  /** Display name. A brand name, so it is not translated. */
  name: string;
  /** NAPAS bank identification number, as `BankAccount.bankBin` stores it. */
  bin: string;
}

/**
 * The banks offered in the bank select, in display order.
 * Reference data, not a user setting. Source of the BINs: ADR 0075.
 */
export const BANKS: readonly Bank[] = [
  { name: "Vietcombank", bin: "970436" },
  { name: "VietinBank", bin: "970415" },
  { name: "BIDV", bin: "970418" },
  { name: "Agribank", bin: "970405" },
  { name: "Techcombank", bin: "970407" },
  { name: "MB Bank", bin: "970422" },
  { name: "ACB", bin: "970416" },
  { name: "VPBank", bin: "970432" },
  { name: "TPBank", bin: "970423" },
  { name: "Sacombank", bin: "970403" },
  { name: "HDBank", bin: "970437" },
  { name: "VIB", bin: "970441" },
  { name: "SHB", bin: "970443" },
  { name: "OCB", bin: "970448" },
  { name: "MSB", bin: "970426" },
];
