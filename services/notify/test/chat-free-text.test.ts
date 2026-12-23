import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { createAiChat, type AiChatMessage } from "../src/commands/ai-chat";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { InMemoryBotStore, createTelegramBotService } from "../src/channels/telegram-bots";
import { InMemoryDiscordBotStore, createDiscordBotService } from "../src/channels/discord-bots";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";
import {
  APPLICATION_ID,
  InteractionDiscordFake,
  slashCommand,
} from "./helpers/discord-interaction-fake";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "en",
});
const KEY = Buffer.alloc(32, 9);
const CHAT = "5151";
const CHANNEL = "555";

let clock: SimClock;
let telegram: WebhookTelegramFake;
let discord: InteractionDiscordFake;
let asked: AiChatMessage[];
let answer: (m: AiChatMessage) => Promise<string | null>;
let app: ReturnType<typeof createApp>;
let discordPath: string;

beforeEach(async () => {
  clock = new SimClock("2026-12-15T00:00:00.000Z");
  telegram = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  discord = new InteractionDiscordFake({ clock, token: "SECRET-discord-bot-token" });
  await telegram.start();
  await discord.start();
  asked = [];
  answer = async (m) => `echo ${m.text}`;
  const links = new InMemoryChannelLinkStore();
  const shared = {
    links,
    secretKey: KEY,
    publicBaseUrl: "https://notify.example.test",
    clock,
    locale: "en" as const,
    publish: async () => {},
  };
  app = createApp(config, {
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
    chat: async (m) => {
      asked.push(m);
      return answer(m);
    },
  });
  const connect = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });
  await connect("/channels/telegram", { botToken: telegram.token, botUsername: "fake_bot" });
  const res = await connect("/channels/discord", {
    botToken: discord.token,
    applicationId: APPLICATION_ID,
    publicKey: discord.publicKey,
  });
  discordPath = new URL(res.json().data.interactionsUrl).pathname;
  links.add({ userId: "u1", channel: "telegram", externalId: CHAT });
  links.add({ userId: "u1", channel: "discord", externalId: CHANNEL });
});
afterEach(async () => {
  await app.close();
  await telegram.stop();
  await discord.stop();
});

let nextId = 0;
const update = (message: object, chat = CHAT, updateId = ++nextId) =>
  app.inject({
    method: "POST",
    url: new URL(telegram.webhookUrl!).pathname,
    headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
    payload: {
      update_id: updateId,
      message: { message_id: 1, chat: { id: Number(chat), type: "private" }, ...message },
    },
  });

const interaction = (body: object) => {
  const { headers, payload } = discord.signed(body);
  return app.inject({ method: "POST", url: discordPath, headers, payload });
};

/** A command typed in the DM with the bot: channel type 1, context BOT_DM. */
const inBotDm = (command: object, extra: object = {}) =>
  interaction({
    ...command,
    id: String(++nextId),
    channel: { id: CHANNEL, type: 1 },
    context: 1,
    ...extra,
  });
const chatCommand = (text: string) =>
  slashCommand("chat", { options: [{ name: "message", type: 3, value: text }] });
const sayDiscord = (text: string, extra: object = {}) => inBotDm(chatCommand(text), extra);

describe("free text in a linked Telegram chat", () => {
  it("is answered by the user's model in that chat", async () => {
    expect((await update({ text: "bought milk 35k" })).statusCode).toBe(200);
    await app.chatIdle();
    expect(asked).toEqual([
      { userId: "u1", text: "bought milk 35k", channel: "telegram", untrusted: false },
    ]);
    expect(telegram.lastBotMessage(CHAT)?.text).toBe("echo bought milk 35k");
  });

  it("answers the webhook before the model does, and keeps the order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = async (m) => {
      await gate;
      return m.text;
    };
    await update({ text: "first" });
    await update({ text: "second" });
    expect(asked.length).toBeLessThanOrEqual(1);
    release();
    await app.chatIdle();
    expect(asked.map((m) => m.text)).toEqual(["first", "second"]);
  });

  it.each([
    ["forward_origin", { type: "user" }],
    ["forward_date", 1_700_000_000],
    ["via_bot", { id: 7 }],
  ])("is marked untrusted when it carries %s", async (field, value) => {
    await update({ text: "/spend 500k", [field]: value });
    await app.chatIdle();
    expect(asked[0]!.untrusted).toBe(true);
  });

  it("is answered once when the same update is delivered again", async () => {
    await update({ text: "/spend 45k" }, CHAT, 77);
    expect((await update({ text: "/spend 45k" }, CHAT, 77)).statusCode).toBe(200);
    await app.chatIdle();
    await update({ text: "/spend 45k" }, CHAT, 77);
    await app.chatIdle();
    expect(asked).toHaveLength(1);
  });

  it("is ignored from another chat", async () => {
    await update({ text: "hello" }, "9999");
    await app.chatIdle();
    expect(asked).toEqual([]);
  });

  it("says so when the answer cannot be had", async () => {
    answer = async () => null;
    await update({ text: "hello" });
    await app.chatIdle();
    expect(telegram.lastBotMessage(CHAT)?.text).toContain("could not answer");
  });

  it("splits an answer longer than a chat message", async () => {
    const sent: string[] = [];
    answer = async () => `${"a".repeat(1900)} ${"b".repeat(1900)}`;
    await update({ text: "tell me a lot" });
    await app.chatIdle();
    sent.push(telegram.lastBotMessage(CHAT)!.text);
    expect(sent[0]).toBe("b".repeat(1900));
  });
});

describe("a message in a linked Discord chat", () => {
  it("registers the chat command", () => {
    const names = discord.commandRegistrations.at(-1)!.commands.map((c) => c.name);
    expect(names).toContain("chat");
  });

  it("sends the text of /chat to the model", async () => {
    await sayDiscord("how is my budget?");
    await app.chatIdle();
    expect(asked).toEqual([
      { userId: "u1", text: "how is my budget?", channel: "discord", untrusted: false },
    ]);
    expect(discord.lastBotMessage(CHANNEL)?.text).toBe("echo how is my budget?");
  });

  it("forwards another slash command as its text", async () => {
    await inBotDm(slashCommand("today"));
    await app.chatIdle();
    expect(asked.map((m) => m.text)).toEqual(["/today"]);
  });

  it("is answered once when the same interaction is delivered again", async () => {
    await sayDiscord("hi", { id: "4242" });
    await sayDiscord("hi", { id: "4242" });
    await app.chatIdle();
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["a server channel", { guild_id: "1", channel: { id: CHANNEL, type: 0 }, context: 0 }],
    ["a group DM", { channel: { id: CHANNEL, type: 3 }, context: 2 }],
    ["a DM between two users", { channel: { id: CHANNEL, type: 1 }, context: 2 }],
    ["an unnamed kind of channel", { channel: undefined, context: undefined }],
  ])("is not answered in %s", async (_name, where) => {
    await sayDiscord("show my budget", where);
    await app.chatIdle();
    expect(asked).toEqual([]);
    expect(discord.lastBotMessage(CHANNEL)?.text).toContain("direct message");
  });
});

describe("the call to ai", () => {
  const message = { userId: "u1", text: "hi", channel: "telegram", untrusted: false } as const;

  it("posts the text for that user and channel", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const chat = createAiChat(() => "http://ai", (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            messageId: "m1",
            reply: { text: "yo" },
            pendingConfirmations: [],
            degraded: false,
          },
        }),
      );
    }) as typeof fetch);
    expect(await chat(message)).toBe("yo");
    expect(seen!.url).toBe("http://ai/chat/message");
    expect(seen!.init.headers).toMatchObject({ "x-user-id": "u1", "x-chat-channel": "telegram" });
    expect(JSON.parse(String(seen!.init.body))).toEqual({ text: "hi", untrusted: false });
  });

  it("answers null when ai fails", async () => {
    const chat = createAiChat(
      () => "http://ai",
      (async () => new Response("", { status: 500 })) as typeof fetch,
    );
    expect(await chat(message)).toBeNull();
  });
});
