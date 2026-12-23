/**
 * The made-up bank of the demo (#958): a sender, a DKIM key made at startup, the forwarding mail
 * of the step 4 account and the delivery of a test receipt. Everything here needs DEMO_LOGIN=1 and
 * refuses production; without it no key exists and ingest keeps its real DKIM verification.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:dns/promises";
import {
  BankAccountListResponseSchema,
  BankMailSettingListResponseSchema,
  SETTINGS,
} from "@my-wife/contracts";
import {
  BASIC_BANK_TEMPLATE,
  createMailauthVerifier,
  fingerprintOfMail,
  forwardingAddress,
  MemoryForwardingAddressStore,
  MemoryForwardingStore,
  SECRET_HEADER,
  WEBHOOK_PATH,
  type IngestDeps,
} from "@my-wife/ingest";
import {
  BANK_DKIM_DOMAIN,
  BANK_SENDER,
  createDkimKey,
  dkimTxtRecord,
  signEmail,
} from "@my-wife/test-kit";
import { DEMO_BANK_MAIL_USER_ID } from "./demo-onboarding";
import { DEMO_USER_ID } from "./demo-state";

export const DEMO_BANK_SENDER = BANK_SENDER;
export const DEMO_BANK_DKIM_DOMAIN = BANK_DKIM_DOMAIN;
export const DEMO_BANK_SENDER_KEY = "demo_bank";
const DEMO_MAIL_DOMAIN = "in.mywife.example";
/** The artboard's sample values; both made up. */
const DEMO_ADDRESS_TOKEN = "7f3k9";
export const DEMO_FORWARDING_ADDRESS = forwardingAddress(DEMO_ADDRESS_TOKEN, DEMO_MAIL_DOMAIN);
/** The main demo user's own made-up address; a token belongs to one account only. */
const DEMO_MAIN_ADDRESS_TOKEN = "7f3m2";
export const DEMO_MAIN_FORWARDING_ADDRESS = forwardingAddress(
  DEMO_MAIN_ADDRESS_TOKEN,
  DEMO_MAIL_DOMAIN,
);
export const DEMO_CONFIRMATION_CODE = "482913771";
/** Made-up amount of the test transfer. */
const TEST_AMOUNT = "10,000";
const TEST_MEMO = "made-up test transfer";
/** The demo bank prints Vietnam local time, as the basic layout reads it. */
const BANK_UTC_OFFSET_MS = 7 * 3_600_000;

type Env = Record<string, string | undefined>;

export type DemoBankMail = {
  /** What the demo replaces in the ingest wiring of the runner. */
  ingest: Partial<IngestDeps> & { addresses: MemoryForwardingAddressStore };
  /** A signed made-up receipt of the account that ends in `accountHint`; `memo` is its details. */
  testReceipt(accountHint: string, now: Date, memo?: string): Promise<Buffer>;
  /** Delivers one receipt per waiting check of the user; answers how many were accepted. */
  deliverTestReceipts(userId: string): Promise<number>;
  /** Delivers the receipt of a made-up transfer the user sent into one of their accounts. */
  deliverTransfer(userId: string, transfer: DemoTransfer): Promise<void>;
};

export type DemoTransfer = {
  /** Last digits of the receiving account. */
  accountHint: string;
  amountVnd: number;
  memo: string;
};

function bankTime(at: Date): string {
  const local = new Date(at.getTime() + BANK_UTC_OFFSET_MS).toISOString();
  const [date, time] = local.slice(0, 19).split("T") as [string, string];
  return `${date.split("-").reverse().join("/")} ${time}`;
}

function rawReceipt(
  accountHint: string,
  now: Date,
  memo = TEST_MEMO,
  amount = TEST_AMOUNT,
): string {
  return [
    `From: Example Bank <${DEMO_BANK_SENDER}>`,
    `To: ${DEMO_FORWARDING_ADDRESS}`,
    "Subject: Balance change",
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomUUID()}@${DEMO_BANK_DKIM_DOMAIN}>`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    "Balance change notice",
    `Account: ****${accountHint}`,
    `Credit: ${amount} VND`,
    `Time: ${bankTime(now)}`,
    `Ref: DEMO${randomBytes(6).toString("hex").toUpperCase()}`,
    `Details: ${memo}`,
    "",
  ].join("\r\n");
}

export async function createDemoBankMail(opts: {
  env: Env;
  /** Where the runner's ingest listens; read per delivery. */
  ingestUrl: () => string;
  /** Where budget listens; read per delivery. Without it the memo has no funding code. */
  budgetUrl?: () => string;
  now?: () => Date;
}): Promise<DemoBankMail | undefined> {
  const { env } = opts;
  if (env.DEMO_LOGIN !== "1") return undefined;
  if (env.NODE_ENV === "production") {
    throw new Error("DEMO_LOGIN must not be set when NODE_ENV is production");
  }
  const now = opts.now ?? (() => new Date());
  const secret = env.INGEST_WEBHOOK_SECRET || randomUUID();

  // Made at every start and kept in memory only: no key is committed or written anywhere.
  const key = createDkimKey("demo");
  const keyName = `${key.selector}._domainkey.${DEMO_BANK_DKIM_DOMAIN}`;
  const verifyDkim = createMailauthVerifier(async (name, rr) =>
    rr === "TXT" && name.toLowerCase() === keyName
      ? [[dkimTxtRecord(key)]]
      : ((await resolve(name, rr)) as string[][]),
  );

  const testReceipt = async (accountHint: string, at: Date, memo?: string, amount?: string) =>
    Buffer.from(
      await signEmail(rawReceipt(accountHint, at, memo, amount), {
        domain: DEMO_BANK_DKIM_DOMAIN,
        key,
        signTime: at,
      }),
    );

  const addresses = new MemoryForwardingAddressStore();
  await addresses.claimToken(DEMO_BANK_MAIL_USER_ID, DEMO_ADDRESS_TOKEN, now());
  await addresses.claimToken(DEMO_USER_ID, DEMO_MAIN_ADDRESS_TOKEN, now());
  const forwarding = new MemoryForwardingStore();
  const ttlHours = SETTINGS["ingest.forward_confirmation_ttl_hours"].default;
  await forwarding.savePending(DEMO_BANK_MAIL_USER_ID, {
    code: DEMO_CONFIRMATION_CODE,
    link: null,
    expiresAt: new Date(now().getTime() + ttlHours * 3_600_000).toISOString(),
  });

  // The layout depends on the sender, subject and labels only, never on the values.
  const template = {
    ...BASIC_BANK_TEMPLATE,
    senderKey: DEMO_BANK_SENDER_KEY,
    fingerprint: await fingerprintOfMail(Buffer.from(rawReceipt("0000", now()))),
  };

  /** Posts a signed mail to the ingest webhook, at the address the user forwards to. */
  const deliver = async (token: string, mail: Buffer) => {
    const res = await fetch(`${opts.ingestUrl()}${WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [SECRET_HEADER]: secret },
      body: JSON.stringify({
        toAddress: forwardingAddress(token, DEMO_MAIL_DOMAIN),
        rawBase64: mail.toString("base64"),
        sizeBytes: mail.length,
      }),
    });
    if (!res.ok) throw new Error(`ingest answered ${res.status} to the made-up receipt`);
  };
  /** The step 4 account has its own address; any other account is given one on request. */
  const tokenOf = (userId: string) =>
    addresses.claimToken(userId, randomBytes(10).toString("hex"), now());

  return {
    ingest: {
      secret,
      verifyDkim,
      templates: [template],
      mailDomain: DEMO_MAIL_DOMAIN,
      addresses,
      forwarding,
    },
    testReceipt,
    async deliverTestReceipts(userId) {
      const read = await fetch(`${opts.ingestUrl()}/bank-mail-settings`, {
        headers: { "x-user-id": userId },
      });
      const body = BankMailSettingListResponseSchema.parse(await read.json());
      if (!body.ok) throw new Error("bank mail settings could not be read");
      const waiting = body.data.settings.filter(
        (s) => s.testState === "waiting" && s.senderAddress === DEMO_BANK_SENDER,
      );
      // The funding code issued for each account goes into the memo, as a transfer would carry it.
      const codes = new Map<string, string>();
      if (opts.budgetUrl) {
        const res = await fetch(`${opts.budgetUrl()}/budget/accounts`, {
          headers: { "x-user-id": userId },
        });
        const accounts = BankAccountListResponseSchema.parse(await res.json());
        if (accounts.ok) {
          for (const a of accounts.data.accounts) {
            if (a.fundingCode) codes.set(a.id, a.fundingCode);
          }
        }
      }
      const token = await tokenOf(userId);
      for (const setting of waiting) {
        const code = codes.get(setting.bankAccountId);
        const mail = await testReceipt(
          setting.bankAccountHint,
          now(),
          code ? `${code} ${TEST_MEMO}` : undefined,
        );
        await deliver(token, mail);
      }
      return waiting.length;
    },
    async deliverTransfer(userId, { accountHint, amountVnd, memo }) {
      const amount = amountVnd.toLocaleString("en-US");
      await deliver(await tokenOf(userId), await testReceipt(accountHint, now(), memo, amount));
    },
  };
}
