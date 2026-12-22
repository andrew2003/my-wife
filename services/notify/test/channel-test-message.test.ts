import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SendTestMessageResponseSchema, type Locale } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createDiscordBotService, InMemoryDiscordBotStore } from "../src/channels/discord-bots";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import {
  APPLICATION_ID,
  InteractionDiscordFake,
  slashCommand,
} from "./helpers/discord-interaction-fake";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const KEY = Buffer.alloc(32, 5);
const TELEGRAM_CHAT = "5151";
const DISCORD_CHANNEL = "555";

let clock: SimClock;
let telegram: WebhookTelegramFake;
let discord: InteractionDiscordFake;
let inbox: InMemoryInbox;
let userLocale: (userId: string) => Promise<Locale>;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  clock = new SimClock("2026-12-22T00:00:00.000Z");
  telegram = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  discord = new InteractionDiscordFake({ clock, token: "SECRET-discord-bot-token" });
  await telegram.start();
  await discord.start();
  inbox = new InMemoryInbox();
  userLocale = async () => "en";
  const shared = {
    links: new InMemoryChannelLinkStore(),
    secretKey: KEY,
    publicBaseUrl: "https://notify.example.test",
    clock,
    publish: async () => {},
  };
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    telegramBots: createTelegramBotService({
      ...shared,
      store: new InMemoryBotStore(),
      telegramBaseUrl: telegram.url,
    }),
    discordBots: createDiscordBotService({
      ...shared,
      store: new InMemoryDiscordBotStore(),
      discordBaseUrl: discord.url,
    }),
    inbox,
    userLocale: (userId) => userLocale(userId),
    now: () => clock.now(),
  });
});
afterEach(async () => {
  await app.close();
  await telegram.stop();
  await discord.stop();
});

const post = (url: string, payload?: object, userId = "u1") =>
  app.inject({ method: "POST", url, headers: { "x-user-id": userId }, payload });

async function linkTelegram() {
  await post("/channels/telegram", { botToken: telegram.token, botUsername: "fake_bot" });
  telegram.injectText(TELEGRAM_CHAT, "/start");
  const res = await fetch(`${telegram.url}/bot${telegram.token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const updates = ((await res.json()) as { result: unknown[] }).result;
  await app.inject({
    method: "POST",
    url: new URL(telegram.webhookUrl!).pathname,
    headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
    payload: updates.at(-1) as object,
  });
  const code = /\b\d{6}\b/.exec(telegram.lastBotMessage(TELEGRAM_CHAT)!.text)![0];
  expect((await post("/channels/telegram/confirm", { code })).statusCode).toBe(200);
}

async function linkDiscord() {
  const connected = await post("/channels/discord", {
    botToken: discord.token,
    applicationId: APPLICATION_ID,
    publicKey: discord.publicKey,
  });
  const url = new URL(connected.json().data.interactionsUrl).pathname;
  const signed = discord.signed(slashCommand("link", { channelId: DISCORD_CHANNEL }));
  const reply = await app.inject({ method: "POST", url, ...signed });
  const code = /\b\d{6}\b/.exec(reply.json().data.content)![0];
  expect((await post("/channels/discord/confirm", { code })).statusCode).toBe(200);
}

const text = (locale: Locale) => renderMessage({ key: "notify.test_message", params: {} }, locale);

const channels = [
  { channel: "telegram", chat: TELEGRAM_CHAT, link: linkTelegram, fake: () => telegram },
  { channel: "discord", chat: DISCORD_CHANNEL, link: linkDiscord, fake: () => discord },
] as const;

describe.each(channels)("test message over $channel", ({ channel, chat, link, fake }) => {
  const url = `/channels/${channel}/test`;
  const sent = () => fake().botMessages(chat);

  it.each(["en", "vi"] as const)("delivers one message in the user's %s locale", async (locale) => {
    await link();
    userLocale = async () => locale;
    const before = sent().length;
    const res = await post(url);
    expect(res.statusCode).toBe(200);
    expect(SendTestMessageResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { delivered: true },
    });
    expect(
      sent()
        .slice(before)
        .map((m) => m.text),
    ).toEqual([text(locale)]);
    const entries = await inbox.list("u1");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ delivery: channel, message: { locale } });
  });

  it("uses the product language when the user's locale cannot be read", async () => {
    await link();
    userLocale = async () => {
      throw new Error("identity down");
    };
    expect((await post(url)).statusCode).toBe(200);
    expect(sent().at(-1)!.text).toBe(text("vi"));
  });

  it("answers notify.not_linked and sends and records nothing", async () => {
    const res = await post(url);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, error: { code: "notify.not_linked" } });
    expect(sent()).toHaveLength(0);
    expect(await inbox.list("u1")).toHaveLength(0);
  });

  it("answers notify.not_delivered when the chat refuses, keeping the message in Messages", async () => {
    await link();
    fake().setDown(true);
    const res = await post(url);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ ok: false, error: { code: "notify.not_delivered" } });
    expect(res.body).not.toContain("SECRET");
    const entries = await inbox.list("u1");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.delivery).toBeUndefined();
  });

  it("does not use another user's link", async () => {
    await link();
    const before = sent().length;
    expect((await post(url, undefined, "u2")).json().error.code).toBe("notify.not_linked");
    expect(sent()).toHaveLength(before);
  });

  it("needs a signed-in user", async () => {
    const res = await app.inject({ method: "POST", url });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("notify.unauthorized");
  });
});
