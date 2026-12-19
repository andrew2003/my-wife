import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createDiscordBotService, InMemoryDiscordBotStore } from "../src/channels/discord-bots";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";
import {
  APPLICATION_ID,
  InteractionDiscordFake,
  buttonTap,
  slashCommand,
} from "./helpers/discord-interaction-fake";

const KEY = Buffer.alloc(32, 5);
const PUBLIC_BASE = "https://notify.example.test";
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const ask = {
  id: "evt-ask",
  occurredAt: "2026-12-15T00:00:00.000Z",
  userId: "u1",
  schemaVersion: EVENT_SCHEMA_VERSION,
  type: "ask.budget_category",
  payload: {
    questionId: "q1",
    kind: "budget_category",
    subjectRef: "anomaly:a1",
    options: [
      { value: "food", labelKey: "notify.option.food" },
      { value: "fun", labelKey: "notify.option.fun" },
    ],
    expiresAt: "2026-12-16T00:00:00.000Z",
    params: {},
  },
} as unknown as EventEnvelope;

let clock: SimClock;
let events: EventEnvelope[];
let links: InMemoryChannelLinkStore;

const replies = () => events.filter((e) => e.type === "notify.reply_received");
const inboxState = async (app: ReturnType<typeof createApp>) =>
  (
    (await app.inject({ url: "/inbox", headers: { "x-user-id": "u1" } })).json() as {
      data: { items: { question: { state: string } | null }[] };
    }
  ).data.items.find((i) => i.question)?.question?.state;

beforeEach(() => {
  clock = new SimClock("2026-12-15T00:00:00.000Z");
  events = [];
  links = new InMemoryChannelLinkStore();
});

describe("question delivery over a linked Telegram chat", () => {
  const CHAT = "5151";
  let fake: WebhookTelegramFake;
  let app: ReturnType<typeof createApp>;
  let hookPath: string;

  const post = async (chat: string, messageId: number, data: string) => {
    fake.tapButton(chat, messageId, data);
    const res = await fetch(`${fake.url}/bot${fake.token}/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const updates = ((await res.json()) as { result: unknown[] }).result;
    return app.inject({
      method: "POST",
      url: hookPath,
      headers: { "x-telegram-bot-api-secret-token": fake.webhookSecretToken! },
      payload: updates.at(-1) as object,
    });
  };

  beforeEach(async () => {
    fake = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
    await fake.start();
    const service = createTelegramBotService({
      store: new InMemoryBotStore(),
      links,
      secretKey: KEY,
      telegramBaseUrl: fake.url,
      publicBaseUrl: PUBLIC_BASE,
      clock,
      locale: "en",
      publish: async () => {},
    });
    app = createApp(config, {
      telegramBots: service,
      now: () => clock.now(),
      publish: async (e) => void events.push(e),
    });
    await app.inject({
      method: "POST",
      url: "/channels/telegram",
      headers: { "x-user-id": "u1" },
      payload: { botToken: fake.token, botUsername: "fake_bot" },
    });
    hookPath = new URL(fake.webhookUrl!).pathname;
    // Link the chat directly; the link flow has its own tests.
    links.add({ userId: "u1", channel: "telegram", externalId: CHAT });
  });
  afterEach(async () => {
    await app.close();
    await fake.stop();
  });

  it("delivers the question with its buttons and a tap answers it once", async () => {
    await app.onAsk(ask);
    const sent = fake.lastBotMessage(CHAT)!;
    expect(sent.buttons.map((b) => b.value)).toEqual(["q1:food", "q1:fun"]);
    expect(await inboxState(app)).toBe("delivered");

    expect((await post(CHAT, 1, "q1:food")).statusCode).toBe(200);
    expect(replies()).toHaveLength(1);
    expect(replies()[0]!.payload).toMatchObject({ questionId: "q1", value: "food", via: "chat" });
    expect(await inboxState(app)).toBe("answered");

    await post(CHAT, 1, "q1:fun");
    expect(replies()).toHaveLength(1);
  });

  it("ignores a tap from a chat identity that is not the linked one", async () => {
    await app.onAsk(ask);
    await post("9999", 1, "q1:food");
    expect(replies()).toHaveLength(0);
    expect(await inboxState(app)).toBe("delivered");
  });

  it("keeps the question in the inbox when the user has no linked chat", async () => {
    links.remove("u1", "telegram");
    await app.onAsk(ask);
    expect(fake.lastBotMessage(CHAT)).toBeUndefined();
    expect(await inboxState(app)).toBe("delivered_inbox_only");
  });
});

describe("question delivery over a linked Discord channel", () => {
  const CHANNEL = "555";
  let fake: InteractionDiscordFake;
  let app: ReturnType<typeof createApp>;
  let hookPath: string;

  const tap = (data: string, channelId = CHANNEL) => {
    const { headers, payload } = fake.signed(buttonTap(data, { channelId }));
    return app.inject({ method: "POST", url: hookPath, headers, payload });
  };

  beforeEach(async () => {
    fake = new InteractionDiscordFake({ clock, token: "SECRET-discord-bot-token" });
    await fake.start();
    const service = createDiscordBotService({
      store: new InMemoryDiscordBotStore(),
      links,
      secretKey: KEY,
      discordBaseUrl: fake.url,
      publicBaseUrl: PUBLIC_BASE,
      clock,
      locale: "en",
      publish: async () => {},
    });
    app = createApp(config, {
      discordBots: service,
      now: () => clock.now(),
      publish: async (e) => void events.push(e),
    });
    const res = await app.inject({
      method: "POST",
      url: "/channels/discord",
      headers: { "x-user-id": "u1" },
      payload: { botToken: fake.token, applicationId: APPLICATION_ID, publicKey: fake.publicKey },
    });
    hookPath = new URL(res.json().data.interactionsUrl).pathname;
    links.add({ userId: "u1", channel: "discord", externalId: CHANNEL });
  });
  afterEach(async () => {
    await app.close();
    await fake.stop();
  });

  it("delivers the question and a button tap answers it once", async () => {
    await app.onAsk(ask);
    expect(fake.lastBotMessage(CHANNEL)?.buttons.map((b) => b.value)).toEqual([
      "q1:food",
      "q1:fun",
    ]);
    expect(await inboxState(app)).toBe("delivered");

    expect((await tap("q1:fun")).statusCode).toBe(200);
    expect(replies()).toHaveLength(1);
    expect(replies()[0]!.payload).toMatchObject({ value: "fun", via: "chat" });

    await tap("q1:food");
    expect(replies()).toHaveLength(1);
  });

  it("ignores a tap from another channel and keeps slash commands out of the answer path", async () => {
    await app.onAsk(ask);
    await tap("q1:food", "777");
    const { headers, payload } = fake.signed(slashCommand("today", { channelId: CHANNEL }));
    await app.inject({ method: "POST", url: hookPath, headers, payload });
    expect(replies()).toHaveLength(0);
  });
});
