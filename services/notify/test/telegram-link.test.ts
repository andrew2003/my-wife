import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import {
  InMemoryBotStore,
  createTelegramBotService,
  type TelegramBotService,
} from "../src/channels/telegram-bots";
import { InMemoryChannelLinkStore, type PublishedEvent } from "../src/channels/channel-service";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const KEY = Buffer.alloc(32, 9);
const CHAT = "5151";
const PUBLIC_BASE = "https://notify.example.test";

let fake: WebhookTelegramFake;
let clock: SimClock;
let store: InMemoryBotStore;
let links: InMemoryChannelLinkStore;
let events: PublishedEvent[];
let logs: string[];
let failPublish: boolean;
let service: TelegramBotService;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  clock = new SimClock("2026-12-15T00:00:00.000Z");
  fake = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await fake.start();
  store = new InMemoryBotStore();
  links = new InMemoryChannelLinkStore();
  events = [];
  logs = [];
  failPublish = false;
  service = createTelegramBotService({
    store,
    links,
    secretKey: KEY,
    telegramBaseUrl: fake.url,
    publicBaseUrl: PUBLIC_BASE,
    clock,
    locale: "en",
    publish: async (e) => {
      if (failPublish) throw new Error("bus down");
      events.push(e);
    },
    log: (line) => logs.push(line),
  });
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    telegramBots: service,
  });
});
afterEach(async () => {
  await app.close();
  await fake.stop();
});

const creds = () => ({ botToken: fake.token, botUsername: "fake_bot" });

async function connect(userId = "u1") {
  const res = await app.inject({
    method: "POST",
    url: "/channels/telegram",
    headers: { "x-user-id": userId },
    payload: creds(),
  });
  return res;
}

function webhookPath(): string {
  const url = new URL(fake.webhookUrl!);
  return url.pathname;
}

async function sendToWebhook(text: string, chat = CHAT) {
  fake.injectText(chat, text);
  const res = await fetch(`${fake.url}/bot${fake.token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const updates = ((await res.json()) as { result: unknown[] }).result;
  return app.inject({
    method: "POST",
    url: webhookPath(),
    headers: { "x-telegram-bot-api-secret-token": fake.webhookSecretToken! },
    payload: updates.at(-1) as object,
  });
}

const confirm = (code: unknown, userId = "u1") =>
  app.inject({
    method: "POST",
    url: "/channels/telegram/confirm",
    headers: { "x-user-id": userId },
    payload: { code },
  });

const status = (userId = "u1") =>
  app.inject({ method: "GET", url: "/channels/telegram", headers: { "x-user-id": userId } });

/** The six-digit code in the newest message the bot sent to the chat. */
const sentCode = (chat = CHAT) => /\b\d{6}\b/.exec(fake.lastBotMessage(chat)?.text ?? "")![0];

const wrongFor = (code: string) => (code === "000000" ? "000001" : "000000");

/** Connects, presses Start in the chat and returns the code the bot sent. */
async function started(chat = CHAT) {
  await connect();
  await sendToWebhook("/start", chat);
  return sentCode(chat);
}

describe("per-user Telegram bot link", () => {
  it("accepts the credentials and registers a webhook with a secret path, without a code", async () => {
    const res = await connect();
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ ok: true, data: { botUsername: "fake_bot" } });
    expect(fake.webhookUrl).toMatch(
      new RegExp(`^${PUBLIC_BASE}/webhooks/telegram/[A-Za-z0-9_-]{32,}$`),
    );
  });

  it("sends a six-digit code to the chat that pressed Start and returns it to no one", async () => {
    const connectRes = await connect();
    const hook = await sendToWebhook("/start");
    expect(hook.statusCode).toBe(200);
    const code = sentCode();
    const read = await status();
    for (const body of [connectRes.body, hook.body, read.body]) {
      expect(body).not.toContain(code);
      expect(body).not.toContain(fake.token);
    }
    expect(read.json().data).toEqual({ connected: true, linked: false, botUsername: "fake_bot" });
    expect(links.findByUser("u1", "telegram")).toBeUndefined();
    expect(events).toHaveLength(0);
  });

  it("sends no code for ordinary text", async () => {
    await connect();
    await sendToWebhook("hello");
    expect(fake.lastBotMessage(CHAT)).toBeUndefined();
  });

  it("links the chat of the code when it is confirmed and emits channel.linked", async () => {
    const code = await started();
    const res = await confirm(code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { linked: true } });
    expect(links.findByUser("u1", "telegram")?.externalId).toBe(CHAT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "channel.linked",
      payload: { channel: "telegram" },
      context: { userId: "u1", channel: "telegram", externalId: CHAT },
    });
    expect(fake.lastBotMessage(CHAT)?.text).toBe("Your bot is connected.");
    expect((await status()).json().data).toMatchObject({ connected: true, linked: true });
  });

  it("refuses a wrong, malformed or replayed code", async () => {
    const code = await started();
    for (const bad of [wrongFor(code), "12ab", 123456]) {
      const res = await confirm(bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("notify.invalid_code");
    }
    expect(links.findByUser("u1", "telegram")).toBeUndefined();
    expect((await confirm(code)).statusCode).toBe(200);
    expect((await confirm(code)).json().error.code).toBe("notify.invalid_code");
    expect(events).toHaveLength(1);
  });

  it("refuses an expired code and accepts a new one after Start again", async () => {
    const code = await started();
    await clock.advanceTo("2026-12-15T01:00:00.000Z");
    const res = await confirm(code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("notify.code_expired");
    expect((await status()).json().data.linked).toBe(false);
    await sendToWebhook("/start");
    expect((await confirm(sentCode())).statusCode).toBe(200);
  });

  it("locks a code after five wrong attempts, until the bot sends a new one", async () => {
    const code = await started();
    for (let i = 0; i < 5; i += 1) expect((await confirm(wrongFor(code))).statusCode).toBe(400);
    const res = await confirm(code);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe("notify.too_many_attempts");
    expect(links.findByUser("u1", "telegram")).toBeUndefined();
    await sendToWebhook("/start");
    expect((await confirm(sentCode())).statusCode).toBe(200);
  });

  it("limits attempts per user over a day, whatever new codes or reconnects", async () => {
    let code = await started();
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < 5; i += 1) expect((await confirm(wrongFor(code))).statusCode).toBe(400);
      await sendToWebhook("/start");
      code = sentCode();
    }
    expect((await confirm(code)).json().error.code).toBe("notify.too_many_attempts");
    code = await started();
    expect((await confirm(code)).statusCode).toBe(429);
    expect(links.findByUser("u1", "telegram")).toBeUndefined();

    await clock.advanceTo("2026-12-16T00:00:00.000Z");
    await sendToWebhook("/start");
    expect((await confirm(sentCode())).statusCode).toBe(200);
  });

  it("refuses a webhook call without the registered secret token", async () => {
    await connect();
    const update = { message: { text: "/start", chat: { id: 5151, type: "private" } } };
    for (const headers of [{}, { "x-telegram-bot-api-secret-token": "wrong" }]) {
      const res = await app.inject({
        method: "POST",
        url: webhookPath(),
        headers,
        payload: update,
      });
      expect(res.statusCode).toBe(404);
    }
    expect(fake.lastBotMessage(CHAT)).toBeUndefined();
  });

  it("does not let another user confirm the code", async () => {
    const code = await started();
    expect((await confirm(code, "u2")).json().error.code).toBe("notify.invalid_code");
    expect(links.findByUser("u2", "telegram")).toBeUndefined();
  });

  it("publishes once when the same code is confirmed twice at the same time", async () => {
    const code = await started();
    const results = await Promise.all([confirm(code), confirm(code)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(events).toHaveLength(1);
  });

  it("stays unlinked and keeps the code when the event cannot be published", async () => {
    const code = await started();
    failPublish = true;
    const res = await confirm(code);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("notify.event_unavailable");
    expect(links.findByUser("u1", "telegram")).toBeUndefined();
    failPublish = false;
    expect((await confirm(code)).statusCode).toBe(200);
  });

  it("is unlinked after new credentials until the new code is confirmed", async () => {
    await confirm(await started());
    await connect();
    expect((await status()).json().data.linked).toBe(false);
    await sendToWebhook("/start", "888");
    await confirm(sentCode("888"));
    expect(links.findByUser("u1", "telegram")?.externalId).toBe("888");
    expect(events.map((e) => e.name)).toEqual(["channel.linked", "channel.linked"]);
  });

  it("answers 404 for an unknown webhook secret", async () => {
    await connect();
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/telegram/not-a-real-secret",
      payload: { update_id: 1 },
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects a token that Telegram does not accept without echoing it", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/channels/telegram",
      headers: { "x-user-id": "u1" },
      payload: { botToken: "999:wrong-token-value", botUsername: "fake_bot" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain("wrong-token-value");
    expect(store.dump()).toHaveLength(0);
  });

  it("rejects a username that does not belong to the token", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/channels/telegram",
      headers: { "x-user-id": "u1" },
      payload: { botToken: fake.token, botUsername: "someone_else_bot" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("requires a user", async () => {
    const res = await app.inject({ method: "POST", url: "/channels/telegram", payload: creds() });
    expect(res.statusCode).toBe(401);
  });
});

describe("bot credential protection", () => {
  it("stores the token encrypted and never returns or logs it", async () => {
    const connectRes = await connect();
    await sendToWebhook("/start");
    const code = sentCode();
    const confirmRes = await confirm(code);
    const read = await status();

    for (const body of [connectRes.body, confirmRes.body, read.body]) {
      expect(body).not.toContain(fake.token);
      expect(body).not.toContain("SECRET-user-bot-token");
    }
    const persisted = JSON.stringify(store.dump());
    expect(persisted).not.toContain("SECRET-user-bot-token");
    expect(persisted).not.toContain(fake.webhookUrl!.split("/").at(-1)!);
    expect(logs.join("\n")).not.toContain("SECRET-user-bot-token");
    expect(logs.join("\n")).not.toContain(code);
    expect(JSON.stringify(events)).not.toContain("SECRET-user-bot-token");
  });

  it("sends with the decrypted token over plain HTTPS calls", async () => {
    await confirm(await started());
    const channel = await service.channelFor("u1");
    await channel!.send(CHAT, {
      id: "m1",
      class: "urgent",
      message: { key: "notify.test_message", params: {} },
      locale: "en",
      sourceService: "monitor",
      isWakeUp: false,
      createdAt: "2026-12-15T00:00:00.000Z",
    });
    expect(fake.lastBotMessage(CHAT)?.text).toBe("Notification channel connected.");
  });
});
