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
  service = createTelegramBotService({
    store,
    links,
    secretKey: KEY,
    telegramBaseUrl: fake.url,
    publicBaseUrl: PUBLIC_BASE,
    clock,
    locale: "en",
    publish: async (e) => void events.push(e),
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
    payload: updates.at(-1) as object,
  });
}

describe("per-user Telegram bot link", () => {
  it("shows a six-digit code and registers a webhook with a secret path", async () => {
    const res = await connect();
    expect(res.statusCode).toBe(201);
    const { data } = res.json();
    expect(data.code).toMatch(/^\d{6}$/);
    expect(data.botUsername).toBe("fake_bot");
    expect(fake.webhookUrl).toMatch(
      new RegExp(`^${PUBLIC_BASE}/webhooks/telegram/[A-Za-z0-9_-]{32,}$`),
    );
  });

  it("links the channel and emits channel.linked when the code arrives by webhook", async () => {
    const { data } = (await connect()).json();
    const res = await sendToWebhook(data.code);
    expect(res.statusCode).toBe(200);
    expect(links.findByUser("u1", "telegram")?.externalId).toBe(CHAT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "channel.linked",
      payload: { channel: "telegram" },
      context: { userId: "u1", channel: "telegram", externalId: CHAT },
    });
    expect(fake.lastBotMessage(CHAT)?.text).toBe("Your bot is connected.");
    const status = await app.inject({
      method: "GET",
      url: "/channels/telegram",
      headers: { "x-user-id": "u1" },
    });
    expect(status.json().data).toMatchObject({ connected: true, linked: true });
  });

  it("ignores a wrong code, an expired code and a replayed code", async () => {
    const { data } = (await connect()).json();
    const wrong = data.code === "000000" ? "000001" : "000000";
    await sendToWebhook(wrong);
    expect(links.findByUser("u1", "telegram")).toBeUndefined();

    await clock.advanceTo("2026-12-15T01:00:00.000Z");
    await sendToWebhook(data.code);
    expect(links.findByUser("u1", "telegram")).toBeUndefined();
    expect(events).toHaveLength(0);
  });

  it("does not link twice with the same code", async () => {
    const { data } = (await connect()).json();
    await sendToWebhook(data.code);
    await sendToWebhook(data.code, "777");
    expect(links.findByUser("u1", "telegram")?.externalId).toBe(CHAT);
    expect(events).toHaveLength(1);
  });

  it("relinks to a new chat when a linked user reconnects with a new code", async () => {
    await sendToWebhook((await connect()).json().data.code);
    const second = (await connect()).json().data.code;
    await sendToWebhook(second, "888");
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
    const { data } = connectRes.json();
    await sendToWebhook(data.code);
    const status = await app.inject({
      method: "GET",
      url: "/channels/telegram",
      headers: { "x-user-id": "u1" },
    });

    for (const body of [connectRes.body, status.body]) {
      expect(body).not.toContain(fake.token);
      expect(body).not.toContain("SECRET-user-bot-token");
    }
    const persisted = JSON.stringify(store.dump());
    expect(persisted).not.toContain("SECRET-user-bot-token");
    expect(persisted).not.toContain(fake.webhookUrl!.split("/").at(-1)!);
    expect(logs.join("\n")).not.toContain("SECRET-user-bot-token");
    expect(JSON.stringify(events)).not.toContain("SECRET-user-bot-token");
  });

  it("sends with the decrypted token over plain HTTPS calls", async () => {
    const { data } = (await connect()).json();
    await sendToWebhook(data.code);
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
