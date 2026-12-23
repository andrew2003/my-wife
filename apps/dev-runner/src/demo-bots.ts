/**
 * Stand-in Telegram and Discord for the demo: it answers the Bot API calls `notify` makes for the
 * made-up bots, and plays the user's part of linking a chat. It also triggers the made-up bank's
 * test receipt. Demo only, on 127.0.0.1.
 */
import { sign } from "node:crypto";
import Fastify from "fastify";
import {
  DEMO_DISCORD_APPLICATION_ID,
  DEMO_DISCORD_BOT_TOKEN,
  DEMO_DISCORD_PRIVATE_KEY,
  DEMO_DISCORD_PUBLIC_KEY,
  DEMO_TELEGRAM_BOT_TOKEN,
  DEMO_TELEGRAM_BOT_USERNAME,
} from "./demo-values";
import type { DemoTransfer } from "./demo-bank-mail";

const TELEGRAM_CHAT_ID = 1001;
const DISCORD_CHANNEL_ID = "2001";

export type DemoBots = {
  url: string;
  /** Forgets the connected Telegram bot and what was sent, as at start. */
  resetTelegram(): void;
  stop(): Promise<void>;
};

export async function startDemoBots(opts: {
  /** Where the runner's notify service listens; read per request. */
  notifyUrl: () => string;
  port: number;
  /** The clock of notify, which refuses a Discord interaction signed far from its own time. */
  now: () => Date;
  /**
   * The made-up bank; answers how many waiting test checks got a receipt. Without an address it
   * serves the demo account of setup step 4.
   */
  deliverTestReceipt?: (email?: string) => Promise<number>;
  /** The made-up bank; false when the address has no account. */
  deliverTransfer?: (email: string, transfer: DemoTransfer) => Promise<boolean>;
}): Promise<DemoBots> {
  const app = Fastify({ logger: false });
  const telegramSent: string[] = [];
  /** Kept across a reset, so a message id is never used twice. */
  let lastMessageId = 0;
  let webhook: { path: string; secretToken: string } | undefined;

  app.post("/*", async (req, reply) => {
    const call = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
    if (!call) return reply.callNotFound();
    const [, token, method] = call;
    if (token !== DEMO_TELEGRAM_BOT_TOKEN) return reply.code(401).send({ ok: false });
    const body = (req.body ?? {}) as { url?: string; secret_token?: string; text?: string };
    if (method === "getMe") {
      return { ok: true, result: { id: 1, is_bot: true, username: DEMO_TELEGRAM_BOT_USERNAME } };
    }
    if (method === "setWebhook") {
      const path = /\/webhooks\/telegram\/[\w-]+$/.exec(body.url ?? "")?.[0];
      if (path) webhook = { path, secretToken: body.secret_token ?? "" };
    }
    if (method === "sendMessage") {
      telegramSent.push(body.text ?? "");
      return { ok: true, result: { message_id: ++lastMessageId } };
    }
    return { ok: true, result: true };
  });

  const asBot = (authorization: string | undefined) =>
    authorization === `Bot ${DEMO_DISCORD_BOT_TOKEN}`;
  app.get("/api/v10/applications/@me", async (req, reply) =>
    asBot(req.headers.authorization)
      ? { id: DEMO_DISCORD_APPLICATION_ID, verify_key: DEMO_DISCORD_PUBLIC_KEY }
      : reply.code(401).send({}),
  );
  app.put("/api/v10/applications/:id/commands", async (req, reply) =>
    asBot(req.headers.authorization) ? req.body : reply.code(401).send({}),
  );
  app.post("/api/v10/channels/:id/messages", async (req, reply) =>
    asBot(req.headers.authorization) ? { id: "1" } : reply.code(401).send({}),
  );

  /** The user presses Start in the Telegram bot; answers with what the bot wrote. */
  app.get("/telegram/start", async (_req, reply) => {
    if (!webhook) return reply.code(409).send({ error: "connect the made-up Telegram bot first" });
    const res = await fetch(`${opts.notifyUrl()}${webhook.path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": webhook.secretToken,
      },
      body: JSON.stringify({
        message: { text: "/start", chat: { id: TELEGRAM_CHAT_ID, type: "private" } },
      }),
    });
    if (!res.ok) return reply.code(502).send({ error: `notify answered ${res.status}` });
    return { replies: telegramSent };
  });

  /**
   * The user runs `/link` in Discord. `endpoint` is the Interactions Endpoint URL setup shows;
   * only its path is used, so nothing is ever sent anywhere but to the runner's notify.
   */
  app.get("/discord/link", async (req, reply) => {
    const { endpoint = "" } = req.query as { endpoint?: string };
    const path = /\/webhooks\/discord\/[\w-]+$/.exec(endpoint)?.[0];
    if (!path) return reply.code(400).send({ error: "endpoint must be the URL setup shows" });
    const payload = JSON.stringify({
      id: "1",
      application_id: DEMO_DISCORD_APPLICATION_ID,
      type: 2,
      token: "demo-interaction",
      channel_id: DISCORD_CHANNEL_ID,
      member: { user: { id: "3001" } },
      data: { id: "1", name: "link", type: 1, options: [] },
    });
    const timestamp = String(Math.floor(opts.now().getTime() / 1000));
    const res = await fetch(`${opts.notifyUrl()}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": sign(
          null,
          Buffer.from(timestamp + payload),
          DEMO_DISCORD_PRIVATE_KEY,
        ).toString("hex"),
        "x-signature-timestamp": timestamp,
      },
      body: payload,
    });
    if (!res.ok) return reply.code(502).send({ error: `notify answered ${res.status}` });
    const answer = (await res.json()) as { data?: { content?: string } };
    return { replies: [answer.data?.content ?? ""] };
  });

  const { deliverTestReceipt } = opts;
  if (deliverTestReceipt) {
    /** The bank mail of the test transfer arrives, by default at the step 4 account. */
    app.get("/bank/test-receipt", async (req, reply) => {
      const { email } = req.query as { email?: string };
      const delivered = await deliverTestReceipt(email);
      if (delivered === 0) {
        return reply.code(409).send({ error: "start the test check in setup step 4 first" });
      }
      return { delivered };
    });
  }

  const { deliverTransfer } = opts;
  if (deliverTransfer) {
    /** The bank mail of a transfer the user sent: `account` is its last digits. */
    app.get("/bank/transfer", async (req, reply) => {
      const q = req.query as Record<string, string | undefined>;
      const amountVnd = Number(q.amount);
      if (!q.email || !q.account || !q.memo || !Number.isSafeInteger(amountVnd) || amountVnd <= 0) {
        return reply.code(400).send({ error: "email, account, amount and memo are needed" });
      }
      const transfer = { accountHint: q.account, amountVnd, memo: q.memo };
      if (!(await deliverTransfer(q.email, transfer))) {
        return reply.code(404).send({ error: "no account has this address" });
      }
      return { delivered: 1 };
    });
  }

  await app.listen({ host: "127.0.0.1", port: opts.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;
  const resetTelegram = () => {
    webhook = undefined;
    telegramSent.length = 0;
  };
  return { url: `http://127.0.0.1:${port}`, resetTelegram, stop: () => app.close() };
}
