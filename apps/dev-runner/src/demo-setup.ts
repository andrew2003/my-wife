/**
 * Gives the two setup accounts of the demo (#958) what lives in the running services: the made-up
 * bot, API key and consents, the cycle draft, and for step 5 two accounts whose test receipt was
 * read. It goes through the services' own routes, so the seed cannot drift from them. Demo only.
 */
import { randomUUID } from "node:crypto";
import type { ConsentKind } from "@my-wife/contracts";
import { CONSENT_TEXT_VERSIONS } from "@my-wife/identity";
import {
  DEMO_BANK_DKIM_DOMAIN,
  DEMO_BANK_SENDER,
  DEMO_BANK_SENDER_KEY,
  type DemoBankMail,
} from "./demo-bank-mail";
import { DEMO_BANK_MAIL_USER_ID, DEMO_COMMITMENT_USER_ID } from "./demo-onboarding";
import { DEMO_USER_ID } from "./demo-state";
import {
  DEMO_DISCORD_APPLICATION_ID,
  DEMO_DISCORD_BOT_TOKEN,
  DEMO_DISCORD_PUBLIC_KEY,
  DEMO_LLM_API_KEY,
} from "./demo-values";
import type { Runner } from "./runner";

/** A bank BIN from the bank list (ADR 0075); the budget service refuses unlisted BINs. */
const DEMO_BANK_BIN = "970436";
const COMMITMENT_ACCOUNTS = [
  { kind: "penalty_savings", name: "Demo penalty", code: "PS", accountNumber: "9990001111" },
  { kind: "spending", name: "Demo spending", code: "SP", accountNumber: "9990002222" },
] as const;

export async function send<T>(
  url: string,
  headers: Record<string, string>,
  body?: unknown,
  method = "POST",
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`demo seed: ${method} ${new URL(url).pathname} ${res.status}`);
  return (await res.json()) as T;
}

/** The made-up chat bot, API key and consents of setup step 3, and the draft of step 2. */
async function seedConnections(
  runner: Runner,
  fakesUrl: string,
  userId: string,
  now: Date,
  consents: readonly ConsentKind[],
) {
  const user = { "x-user-id": userId };
  await runner.publish({
    id: randomUUID(),
    type: "onboarding.step_completed",
    occurredAt: now.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: false },
  });

  // Discord: its stand-in keeps no state, so the Telegram one stays untouched for hand use.
  const connected = await send<{ data: { interactionsUrl: string } }>(
    `${runner.urls.notify}/channels/discord`,
    user,
    {
      botToken: DEMO_DISCORD_BOT_TOKEN,
      applicationId: DEMO_DISCORD_APPLICATION_ID,
      publicKey: DEMO_DISCORD_PUBLIC_KEY,
    },
  );
  const endpoint = encodeURIComponent(connected.data.interactionsUrl);
  const linked = await send<{ replies: string[] }>(
    `${fakesUrl}/discord/link?endpoint=${endpoint}`,
    {},
    undefined,
    "GET",
  );
  const code = /\b\d{6}\b/.exec(linked.replies.at(-1) ?? "")?.[0];
  await send(`${runner.urls.notify}/channels/discord/confirm`, user, { code });

  await send(`${runner.urls.ai}/keys`, user, { apiKey: DEMO_LLM_API_KEY });
  for (const kind of consents) {
    await send(`${runner.urls.identity}/consents`, user, {
      kind,
      textVersion: CONSENT_TEXT_VERSIONS[kind] ?? 1,
    });
  }
}

async function seedTestedAccounts(runner: Runner, bank: DemoBankMail, userId: string) {
  const user = { "x-user-id": userId };
  for (const account of COMMITMENT_ACCOUNTS) {
    const created = await send<{ data: { account: { id: string } } }>(
      `${runner.urls.budget}/budget/accounts`,
      user,
      {
        ...account,
        bankBin: DEMO_BANK_BIN,
        holderName: "NGUYEN VAN MAU",
        mailSender: DEMO_BANK_SENDER,
        mailSubjectKeyword: "Balance change",
      },
    );
    const settings = `${runner.urls.ingest}/bank-mail-settings/${created.data.account.id}`;
    await send(settings, user, { senderAddress: DEMO_BANK_SENDER, expectMail: true }, "PUT");
    await send(`${settings}/test`, user);
  }
  await bank.deliverTestReceipts(userId);
}

export async function seedDemoSetupServices(opts: {
  runner: Runner;
  /** The stand-in bots. */
  fakesUrl: string;
  bank: DemoBankMail;
  now: Date;
}): Promise<void> {
  const { runner, fakesUrl, bank, now } = opts;
  await send(
    `${runner.urls.identity}/admin/sender-map`,
    { "x-user-id": DEMO_USER_ID, "x-user-role": "admin" },
    {
      senderKey: DEMO_BANK_SENDER_KEY,
      senderAddress: DEMO_BANK_SENDER,
      dkimDomain: DEMO_BANK_DKIM_DOMAIN,
    },
    "PUT",
  );
  // The step 4 account signs `email` and `bank` itself, as the user does before the test receipt
  // is read; the commitment account is past that step and keeps them.
  await seedConnections(runner, fakesUrl, DEMO_BANK_MAIL_USER_ID, now, ["camera"]);
  await seedConnections(runner, fakesUrl, DEMO_COMMITMENT_USER_ID, now, [
    "camera",
    "email",
    "bank",
  ]);
  await seedTestedAccounts(runner, bank, DEMO_COMMITMENT_USER_ID);
}
