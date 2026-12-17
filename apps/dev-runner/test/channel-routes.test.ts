import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ConfirmChannelResponseSchema,
  ConnectDiscordBotResponseSchema,
  ConnectTelegramBotResponseSchema,
  DiscordChannelStatusResponseSchema,
  TelegramChannelStatusResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp as gateway } from "@my-wife/gateway";
import { SimClock } from "@my-wife/test-kit";
import {
  InteractionDiscordFake,
  APPLICATION_ID,
  slashCommand,
} from "../../../services/notify/test/helpers/discord-interaction-fake";
import { WebhookTelegramFake } from "../../../services/notify/test/helpers/telegram-webhook-fake";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const TOKEN = "123456:runner-bot-token";
const clock = new SimClock(new Date().toISOString());
const telegram = new WebhookTelegramFake({ clock, token: TOKEN });
const discord = new InteractionDiscordFake({ clock, token: "runner-discord-token" });
const events: EventEnvelope[] = [];
let runner: Runner;
let front: ReturnType<typeof gateway>;

beforeAll(async () => {
  await telegram.start();
  await discord.start();
  runner = await startAll(config, {
    ephemeralPorts: true,
    env: { WEB_URL: "https://app.example.test" },
    notify: { telegramBaseUrl: telegram.url, discordBaseUrl: discord.url, now: () => clock.now() },
    onEvent: (event) => events.push(event),
  });
  // A gateway of its own: the runner's one points at fixed ports. Sessions are faked.
  front = gateway(
    config,
    {},
    {
      upstreams: { ...runner.urls },
      fetch: (async (url: string, init?: RequestInit) =>
        url.endsWith("/sessions/verify")
          ? new Response(JSON.stringify({ ok: true, data: { user: { id: "u1" } } }))
          : fetch(url, init)) as typeof fetch,
    },
  );
});
afterAll(async () => {
  await front?.close();
  await runner?.stop();
  await telegram.stop();
  await discord.stop();
});

const call = (method: "GET" | "POST", url: string, payload?: object) =>
  front.inject({ method, url, headers: { cookie: "mw_session=s" }, payload });
const webhookPath = (url: string) => new URL(url).pathname;
const codeIn = (text: string) => /\b\d{6}\b/.exec(text)![0];

describe("channel routes of the running app, through the gateway", () => {
  it("connects, sends a code, confirms and reports a Telegram bot", async () => {
    const connect = await call("POST", "/api/notify/channels/telegram", {
      botToken: TOKEN,
      botUsername: "fake_bot",
    });
    expect(connect.statusCode).toBe(201);
    expect(ConnectTelegramBotResponseSchema.parse(connect.json()).ok).toBe(true);
    expect(telegram.webhookUrl).toContain("https://app.example.test/api/notify/webhooks/telegram/");

    const hook = await front.inject({
      method: "POST",
      url: webhookPath(telegram.webhookUrl!),
      headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
      payload: { message: { text: "/start", chat: { id: 5151, type: "private" } } },
    });
    expect(hook.statusCode).toBe(200);
    const code = codeIn(telegram.lastBotMessage("5151")!.text!);

    const confirm = await call("POST", "/api/notify/channels/telegram/confirm", { code });
    expect(ConfirmChannelResponseSchema.parse(confirm.json()).ok).toBe(true);
    const status = await call("GET", "/api/notify/channels/telegram");
    const parsed = TelegramChannelStatusResponseSchema.parse(status.json());
    expect(parsed).toMatchObject({ ok: true, data: { linked: true } });
    expect(events.filter((e) => e.type === "channel.linked")).toMatchObject([
      { userId: "u1", schemaVersion: 1, payload: { channel: "telegram" } },
    ]);
  });

  it("does the same for a Discord bot with signed interactions", async () => {
    const connect = await call("POST", "/api/notify/channels/discord", {
      botToken: discord.token,
      applicationId: APPLICATION_ID,
      publicKey: discord.publicKey,
    });
    expect(connect.statusCode).toBe(201);
    const body = ConnectDiscordBotResponseSchema.parse(connect.json());
    if (!body.ok) throw new Error("refused");

    const signed = discord.signed(slashCommand("link", { channelId: "555" }));
    const reply = await front.inject({
      method: "POST",
      url: webhookPath(body.data.interactionsUrl),
      headers: signed.headers,
      payload: signed.payload,
    });
    expect(reply.statusCode).toBe(200);
    const confirm = await call("POST", "/api/notify/channels/discord/confirm", {
      code: codeIn(reply.json().data.content),
    });
    expect(ConfirmChannelResponseSchema.parse(confirm.json()).ok).toBe(true);
    const status = await call("GET", "/api/notify/channels/discord");
    expect(DiscordChannelStatusResponseSchema.parse(status.json())).toMatchObject({
      ok: true,
      data: { linked: true },
    });
  });

  it("answers refusals in the contract error shape", async () => {
    const res = await call("POST", "/api/notify/channels/telegram/confirm", { code: "000000" });
    expect(res.statusCode).toBe(400);
    expect(ConfirmChannelResponseSchema.parse(res.json())).toEqual({
      ok: false,
      error: { code: "notify.invalid_code" },
    });
  });
});
