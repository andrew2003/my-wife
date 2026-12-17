import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth";
import type { DnsResolver } from "../src/dkim";
import { createDkimResolver } from "../src/dkim-trust";

/** Synthetic DKIM key and DNS; no real bank data is committed. */
const good = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (k: typeof good.privateKey) => k.export({ type: "pkcs8", format: "pem" }).toString();
const publicB64 = good.publicKey.export({ type: "spki", format: "der" }).toString("base64");

export const BANK_DOMAIN = "bank.test";
export const BANK_ADDRESS = "alerts@bank.test";
export const SELECTOR = "s1";
export const SUBJECT = "Balance change notice 26/11/2026";

/** The test-only key record; trusted only through `createDkimResolver` with env `test`. */
export const TEST_DKIM_RECORDS: Record<string, string> = {
  [`${SELECTOR}._domainkey.${BANK_DOMAIN}`]: `v=DKIM1; k=rsa; p=${publicB64}`,
};

const notFound: DnsResolver = async (name) => {
  const err = new Error(`ENOTFOUND ${name}`) as Error & { code: string };
  err.code = "ENOTFOUND";
  throw err;
};

/** Resolver that serves only the test bank key, as the test environment does. */
export const testResolver: DnsResolver = createDkimResolver({
  env: "test",
  testRecords: TEST_DKIM_RECORDS,
  fallback: notFound,
});

export type MailOptions = {
  from?: string;
  /** Raw header lines written instead of the default From line, and signed as written. */
  fromLines?: string[];
  subject?: string;
  messageId?: string;
  body?: string;
  sign?: "valid" | "none" | "forged";
};

export const DEBIT_BODY = [
  "Transaction notice",
  "Account: ****1234",
  "Debit: 150,000 VND",
  "Time: 26/11/2026 10:15:30",
  "Ref: FT26330ABC123",
  "Details: MW-C1W1-FOOD-01",
  "Balance: 2,350,000 VND",
].join("\r\n");

export async function buildMail(opts: MailOptions = {}): Promise<Buffer> {
  const from = opts.from ?? BANK_ADDRESS;
  const fromLines = opts.fromLines ?? [`From: Bank <${from}>`];
  const message =
    fromLines.map((line) => `${line}\r\n`).join("") +
    `To: u-tok123@in.example.test\r\n` +
    `Subject: ${opts.subject ?? SUBJECT}\r\n` +
    `Message-ID: <${opts.messageId ?? "m1@bank.test"}>\r\nDate: Thu, 26 Nov 2026 03:15:35 +0000\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n\r\n${opts.body ?? DEBIT_BODY}\r\n`;
  const mode = opts.sign ?? "valid";
  if (mode === "none") return Buffer.from(message);
  const { signatures } = await dkimSign(message, {
    signatureData: [
      {
        signingDomain: BANK_DOMAIN,
        selector: SELECTOR,
        privateKey: pem(mode === "forged" ? other.privateKey : good.privateKey),
      },
    ],
  });
  return Buffer.from(signatures + message);
}

/** Foreign-card pair: the authorization carries no VND amount, the debit carries the final one. */
export const authorizationBody = (o: { time?: string; code?: string; ref?: string } = {}) =>
  [
    "Card authorization",
    "Account: ****1234",
    "Authorization: 9.99 USD",
    "Merchant: GOOGLE*YouTube",
    `Auth code: ${o.code ?? "A12345"}`,
    `Time: ${o.time ?? "25/11/2026 20:00:00"}`,
    `Ref: ${o.ref ?? "AU26329XYZ01"}`,
  ].join("\r\n");

export const foreignDebitBody = (
  o: { time?: string; code?: string; ref?: string; vnd?: string } = {},
) =>
  [
    "Card debit",
    "Account: ****1234",
    `Debit: ${o.vnd ?? "250,000"} VND`,
    "Foreign amount: 9.99 USD",
    "Merchant: GOOGLE*YouTube",
    `Auth code: ${o.code ?? "A12345"}`,
    `Time: ${o.time ?? "26/11/2026 02:00:00"}`,
    `Ref: ${o.ref ?? "FT26330FX001"}`,
  ].join("\r\n");
