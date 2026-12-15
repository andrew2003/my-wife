import type { BankAccount } from "@my-wife/contracts";
import { buildTransferQr, type TransferQrOptions } from "./transfer-qr";

/**
 * Bank account details (spec 10-budget.md section 1). Pure helpers; no I/O.
 *
 * The full account number is needed for the VietQR payload, so it lives on `BankAccount`, but it
 * must never be logged or leave the service: every outgoing view uses `toPublicAccount`.
 */

/** Reserved test BIN used by sample and demo accounts; no real bank. */
export const SAMPLE_BANK_BIN = "970400";

/** Made-up account numbers for the sample accounts, one per kind. */
export const SAMPLE_ACCOUNT_NUMBERS: Record<BankAccount["kind"], string> = {
  spending: "9990000101",
  savings: "9990000102",
  penalty_savings: "9990000103",
};

export const SAMPLE_HOLDER_NAME = "NGUYEN VAN MAU";
export const SAMPLE_MAIL_SENDER = "alerts@bank.example";
export const SAMPLE_MAIL_SUBJECT_KEYWORD = "Balance change";

/** Sample bank details for a new draft account of the given kind. */
export function sampleBankDetails(
  kind: BankAccount["kind"],
): Pick<
  BankAccount,
  "bankBin" | "accountNumber" | "holderName" | "mailSender" | "mailSubjectKeyword"
> {
  return {
    bankBin: SAMPLE_BANK_BIN,
    accountNumber: SAMPLE_ACCOUNT_NUMBERS[kind],
    holderName: SAMPLE_HOLDER_NAME,
    mailSender: SAMPLE_MAIL_SENDER,
    mailSubjectKeyword: SAMPLE_MAIL_SUBJECT_KEYWORD,
  };
}

/** Keeps the last four digits; shorter numbers are fully masked beyond four characters. */
export function maskAccountNumber(accountNumber: string): string {
  if (accountNumber.length <= 4)
    return accountNumber.length < 4 ? "*".repeat(accountNumber.length) : accountNumber;
  return "*".repeat(accountNumber.length - 4) + accountNumber.slice(-4);
}

export type PublicBankAccount = Omit<BankAccount, "accountNumber"> & {
  accountNumberMasked: string;
};

/** The only account shape allowed in responses, logs and audit details. */
export function toPublicAccount(account: BankAccount): PublicBankAccount {
  const { accountNumber, ...rest } = account;
  return { ...rest, accountNumberMasked: maskAccountNumber(accountNumber) };
}

/** True when the fields a plan needs are all filled (spec: "complete fields"). */
export function accountDetailsComplete(account: BankAccount): boolean {
  return [
    account.bankBin,
    account.accountNumber,
    account.holderName,
    account.mailSender,
    account.mailSubjectKeyword,
  ].every((v) => v.trim().length > 0);
}

/** Builds the VietQR payload that pays `amountVnd` into the account with the transfer code. */
export function buildAccountQr(
  account: BankAccount,
  amountVnd: number,
  memo: string,
  options?: TransferQrOptions,
): string {
  return buildTransferQr(
    { bankBin: account.bankBin, accountNumber: account.accountNumber, amountVnd, memo },
    options,
  );
}
