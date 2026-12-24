/** The check-in button of a committed meal, over the shared chat adapter (#1720). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope, type Locale } from "@my-wife/contracts";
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
let published: EventEnvelope[];

beforeEach(async () => {
  clock = new SimClock("2026-11-23T23:00:00.000Z");
  telegram = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  discord = new InteractionDiscordFake({ clock, token: "SECRET-discord-bot-token" });
  await telegram.start();
  await discord.start();
  inbox = new InMemoryInbox();
  userLocale = async () => "en";
  published = [];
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
    publish: async (event) => void published.push(event),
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

const QUESTION_ID = "checkin.lunch.2026-11-24.0123456789abcdef";
const params = { from: "11:30", to: "13:30", minutes: 30, deadline: "13:45" };

const ask = (messageKey = "routine.meal_checkin.lunch"): EventEnvelope =>
  ({
    id: `ask-${QUESTION_ID}`,
    type: "ask.routine_checkin",
    occurredAt: clock.now().toISOString(),
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload: {
      questionId: QUESTION_ID,
      kind: "routine_checkin",
      subjectRef: "routine:lunch",
      options: [{ value: "done", labelKey: "routine.checkin_button" }],
      expiresAt: "2026-11-24T06:46:00.000Z",
      params: { ...params, messageKey },
    },
  }) as unknown as EventEnvelope;

const render = (key: string, locale: Locale = "en", values: Record<string, string | number> = {}) =>
  renderMessage({ key, params: values }, locale);

type Item = {
  author: string;
  text: string | null;
  topic: string;
  question: { state: string; options: Array<{ value: string; label: string }> } | null;
};
const items = async () =>
  (await app.inject({ url: "/inbox", headers: { "x-user-id": "u1" } })).json().data.items as Item[];

const answerOnWeb = () => post("/questions/answer", { questionId: QUESTION_ID, value: "done" });

const replies = () => published.filter((e) => e.type === "notify.reply_received");

beforeEach(async () => {
  await clock.advanceTo("2026-11-24T04:30:00.000Z");
});

describe.each(channels)("meal check-in over $channel", ({ chat, link, fake, tap, channel }) => {
  const sent = () => fake().botMessages(chat);

  it.each(["en", "vi"] as const)("sends the reminder with a button in %s", async (locale) => {
    await link();
    userLocale = async () => locale;
    const before = sent().length;
    await app.onAsk(ask());
    await app.onAsk(ask());
    expect(sent().slice(before)).toHaveLength(1);
    const text = render("routine.meal_checkin.lunch", locale, params);
    expect(text).toContain("13:45");
    expect(sent().at(-1)).toMatchObject({
      text,
      buttons: [{ label: render("routine.checkin_button", locale), value: `${QUESTION_ID}:done` }],
    });
    expect(await items()).toMatchObject([{ author: "bot", text, topic: "routine" }]);
  });

  it("publishes the tap for schedule", async () => {
    await link();
    await app.onAsk(ask());
    await tap(sent().at(-1)!.buttons[0]!.value);
    expect(replies().map((e) => e.payload)).toMatchObject([
      {
        questionId: QUESTION_ID,
        sourceService: "schedule",
        kind: "routine_checkin",
        value: "done",
        answeredAt: "2026-11-24T04:30:00.000Z",
        via: "chat",
      },
    ]);
    expect(replies()[0]!.userId).toBe("u1");
    expect(channel).toBeDefined();
  });

  it("says a tap after the deadline records nothing", async () => {
    await link();
    await app.onAsk(ask());
    const button = sent().at(-1)!.buttons[0]!.value;
    await clock.advanceTo("2026-11-24T06:46:00.000Z");
    await tap(button);
    expect(replies()).toEqual([]);
    expect(sent().at(-1)!.text).toBe(render("routine.checkin_closed"));
  });

  it("stays quiet on a second tap", async () => {
    await link();
    await app.onAsk(ask());
    const button = sent().at(-1)!.buttons[0]!.value;
    await tap(button);
    const count = sent().length;
    await tap(button);
    expect(replies()).toHaveLength(1);
    expect(sent()).toHaveLength(count);
  });

  it("sends the answer of schedule and lists it once", async () => {
    await link();
    const payload = {
      id: "routine-checkin-reply-1",
      message: { key: "routine.checkin_recorded", params: { time: "11:31" } },
    };
    const res = await post("/internal/routine/replies", payload);
    await post("/internal/routine/replies", payload);
    expect(res.statusCode).toBe(200);
    const text = render("routine.checkin_recorded", "en", { time: "11:31" });
    expect(sent().at(-1)!.text).toBe(text);
    expect(await items()).toMatchObject([{ author: "bot", text, topic: "routine" }]);
  });
});

describe("meal check-in in the app", () => {
  it("offers the button in Messages and takes the answer without a linked chat", async () => {
    await app.onAsk(ask());
    expect(await items()).toMatchObject([
      {
        text: render("routine.meal_checkin.lunch", "en", params),
        question: {
          state: "delivered_inbox_only",
          options: [{ value: "done", label: expect.any(String) }],
        },
      },
    ]);
    expect((await answerOnWeb()).json().data).toMatchObject({ accepted: true });
    expect(replies().map((e) => e.payload)).toMatchObject([{ via: "web", value: "done" }]);
    // The owner's answer says whether it was in time, so no generic confirmation is listed.
    const listed = await items();
    expect(listed.map((i) => i.author).sort()).toEqual(["bot", "user"]);
    expect(listed.every((i) => i.topic === "routine")).toBe(true);
  });

  it("keeps a fallback text for a reminder it has no words for", async () => {
    await app.onAsk(ask("routine.meal_checkin.brunch"));
    expect(await items()).toMatchObject([{ text: render("notify.question.routine_checkin") }]);
  });

  it("lists a reply of schedule without a linked chat", async () => {
    const res = await post("/internal/routine/replies", {
      id: "routine-checkin-reply-2",
      message: { key: "routine.checkin_late", params: { time: "14:00" } },
    });
    expect(res.statusCode).toBe(200);
    expect(await items()).toMatchObject([
      { text: render("routine.checkin_late", "en", { time: "14:00" }) },
    ]);
  });

  it("refuses a reply without an id", async () => {
    const res = await post("/internal/routine/replies", {
      message: { key: "routine.checkin_late", params: {} },
    });
    expect(res.statusCode).toBe(400);
  });
});
