/** The wake message with its I-am-up button, over the shared chat adapter (#1457). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { Locale } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createDiscordBotService, InMemoryDiscordBotStore } from "../src/channels/discord-bots";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import {
  APPLICATION_ID,
  buttonTap,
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
let presses: Array<{ userId: string; day: string }>;
let tapTimes: string[];
let scheduleDown: boolean;

beforeEach(async () => {
  clock = new SimClock("2026-11-23T23:00:00.000Z");
  telegram = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  discord = new InteractionDiscordFake({ clock, token: "SECRET-discord-bot-token" });
  await telegram.start();
  await discord.start();
  inbox = new InMemoryInbox();
  userLocale = async () => "en";
  presses = [];
  tapTimes = [];
  scheduleDown = false;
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
    wakeCheckin: async (userId, day, tappedAt) => {
      if (scheduleDown) throw new Error("schedule down");
      presses.push({ userId, day });
      tapTimes.push(tappedAt);
    },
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
  discordWebhook = url;
  const signed = discord.signed(slashCommand("link", { channelId: DISCORD_CHANNEL }));
  const reply = await app.inject({ method: "POST", url, ...signed });
  const code = /\b\d{6}\b/.exec(reply.json().data.content)![0];
  expect((await post("/channels/discord/confirm", { code })).statusCode).toBe(200);
}

const DAY = "2026-11-24";
const render = (key: string, locale: Locale = "en") => renderMessage({ key, params: {} }, locale);

const send = (button: boolean, userId = "u1") =>
  post(
    "/internal/wake/messages",
    {
      message: { key: button ? "routine.wake_up" : "routine.wake_reminder", params: {} },
      day: DAY,
      button,
    },
    userId,
  );

async function tapTelegram(data: string, chat = TELEGRAM_CHAT) {
  telegram.tapButton(chat, telegram.lastBotMessage(TELEGRAM_CHAT)?.id ?? 1, data);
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
}

let discordWebhook = "";
async function tapDiscord(data: string) {
  const signed = discord.signed(buttonTap(data, { channelId: DISCORD_CHANNEL }));
  await app.inject({ method: "POST", url: discordWebhook, ...signed });
}

const channels = [
  {
    channel: "telegram",
    chat: TELEGRAM_CHAT,
    link: linkTelegram,
    fake: () => telegram,
    tap: tapTelegram,
  },
  {
    channel: "discord",
    chat: DISCORD_CHANNEL,
    link: linkDiscord,
    fake: () => discord,
    tap: tapDiscord,
  },
] as const;

describe.each(channels)("wake message over $channel", ({ chat, link, fake, tap }) => {
  const sent = () => fake().botMessages(chat);

  it.each(["en", "vi"] as const)("carries the I-am-up button in %s", async (locale) => {
    await link();
    userLocale = async () => locale;
    const before = sent().length;
    expect((await send(true)).statusCode).toBe(200);
    expect(sent().slice(before)).toHaveLength(1);
    expect(sent().at(-1)).toMatchObject({
      text: render("routine.wake_up", locale),
      buttons: [{ label: render("routine.wake_button", locale), value: `wake.${DAY}:up` }],
    });
  });

  it("hands the tap on to schedule with the day of the button", async () => {
    await link();
    await send(true);
    await tap(sent().at(-1)!.buttons[0]!.value);
    expect(presses).toEqual([{ userId: "u1", day: DAY }]);
  });

  it("passes the time the tap reached the server", async () => {
    await link();
    await send(true);
    await clock.advanceTo("2026-11-23T23:07:30.000Z");
    await tap(sent().at(-1)!.buttons[0]!.value);
    expect(tapTimes).toEqual(["2026-11-23T23:07:30.000Z"]);
  });

  it("asks to tap again when the check-in could not be recorded", async () => {
    await link();
    await send(true);
    scheduleDown = true;
    await tap(`wake.${DAY}:up`);
    expect(sent().at(-1)!.text).toBe(render("routine.wake_button_retry"));
  });

  it("sends a plain message without a button", async () => {
    await link();
    expect((await send(false)).statusCode).toBe(200);
    expect(sent().at(-1)).toMatchObject({ text: render("routine.wake_reminder"), buttons: [] });
  });

  it("lists the message once in Messages as text, however often it is retried", async () => {
    await link();
    await send(true);
    await send(true);
    const entries = await inbox.list("u1");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.thread).toMatchObject({ author: "bot", text: render("routine.wake_up") });
  });

  it("does not claim a button was delivered when the chat refuses it", async () => {
    await link();
    fake().setDown(true);
    expect((await send(true)).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("wake message without a linked chat", () => {
  it("refuses the button, and keeps the plain message in Messages", async () => {
    expect((await send(true)).statusCode).toBe(409);
    expect((await send(false, "u2")).statusCode).toBe(200);
    expect(await inbox.list("u2")).toHaveLength(1);
  });

  it("ignores a tap from a chat that is not the linked one", async () => {
    await linkTelegram();
    await send(true);
    await tapTelegram(`wake.${DAY}:up`, "999");
    expect(presses).toEqual([]);
  });

  it("refuses a call without a user or with a bad day", async () => {
    const anonymous = await app.inject({ method: "POST", url: "/internal/wake/messages" });
    expect(anonymous.statusCode).toBe(401);
    const bad = await post("/internal/wake/messages", {
      message: { key: "routine.wake_up", params: {} },
      day: "today",
      button: true,
    });
    expect(bad.statusCode).toBe(400);
  });
});
