/** `POST /internal/messages`: monitor's urgent message (spec 21 section 3, spec 31 section 1). */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { Locale, OutboundMessage } from "@my-wife/contracts";
import { SimClock, type RouteContext } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import type { PushService } from "../src/push/push-service";
import { renderMessage } from "../src/i18n";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

/** Counts what was asked to be sent, the refused requests aside. */
class CountingTelegramFake extends WebhookTelegramFake {
  readonly sentTexts: string[] = [];

  protected override async handle(ctx: RouteContext): Promise<void> {
    if (ctx.url.pathname.endsWith("/sendMessage")) this.sentTexts.push(String(ctx.body?.text));
    return super.handle(ctx);
  }
}

const CHAT = "5151";
const PARAMS = { seconds: 30, minutes: 5 };

let clock: SimClock;
let telegram: CountingTelegramFake;
let inbox: InMemoryInbox;
let pushed: string[];
let pushFails: boolean;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  // 02:00 in the default time zone: inside the default quiet hours.
  clock = new SimClock("2026-12-21T19:00:00.000Z");
  telegram = new CountingTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await telegram.start();
  inbox = new InMemoryInbox();
  pushed = [];
  pushFails = false;
  const push = {
    publicKey: "k",
    send: async (_userId: string, m: OutboundMessage) => {
      pushed.push(m.id);
      if (pushFails) throw new Error("push down");
      return { delivered: 1, removed: 0, failed: 0, skipped: false };
    },
  } as unknown as PushService;
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    telegramBots: createTelegramBotService({
      links: new InMemoryChannelLinkStore(),
      secretKey: Buffer.alloc(32, 5),
      publicBaseUrl: "https://notify.example.test",
      clock,
      publish: async () => {},
      store: new InMemoryBotStore(),
      telegramBaseUrl: telegram.url,
    }),
    inbox,
    push,
    userLocale: async (): Promise<Locale> => "en",
    now: () => clock.now(),
  });
});
afterEach(async () => {
  await app.close();
  await telegram.stop();
});

const post = (url: string, payload?: object, userId = "u1") =>
  app.inject({ method: "POST", url, headers: { "x-user-id": userId }, payload });

async function link() {
  await post("/channels/telegram", { botToken: telegram.token, botUsername: "fake_bot" });
  telegram.injectText(CHAT, "/start");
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
  const code = /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)!.text)![0];
  expect((await post("/channels/telegram/confirm", { code })).statusCode).toBe(200);
}

const urgent = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: "urgent-t1",
  class: "urgent",
  message: { key: "monitor.urgent.tab_away", params: PARAMS },
  locale: "vi",
  sourceService: "monitor",
  isWakeUp: false,
  createdAt: clock.now().toISOString(),
  ...over,
});
const send = (channel: "web" | "chat", message = urgent()) =>
  post("/internal/messages", { message, channel });
const TEXT = renderMessage({ key: "monitor.urgent.tab_away", params: PARAMS }, "en");
const urgentChats = () => telegram.sentTexts.filter((text) => text === TEXT).length;
const listed = async () => (await inbox.list("u1")).filter((e) => e.message.id === "urgent-t1");

describe("POST /internal/messages", () => {
  it("lists the web stage once with its text and pushes it, without a chat message", async () => {
    await link();
    for (let i = 0; i < 2; i++) {
      const res = await send("web");
      expect(res.json()).toEqual({ ok: true, data: { delivered: true } });
    }
    expect((await listed()).map((e) => e.thread?.text)).toEqual([TEXT]);
    expect(pushed).toEqual(["urgent-t1"]);
    expect(urgentChats()).toBe(0);
  });

  it("still delivers the web stage when the push fails", async () => {
    pushFails = true;
    expect((await send("web")).json().data).toEqual({ delivered: true });
  });

  it("sends the chat stage in quiet hours, in the user's language, once", async () => {
    await link();
    await send("web");
    expect((await send("chat")).json().data).toEqual({ delivered: true });
    expect((await send("chat")).json().data).toEqual({ delivered: true });
    expect(urgentChats()).toBe(1);
    expect(await listed()).toHaveLength(1);
  });

  it("sends one chat message for two requests at the same time", async () => {
    await link();
    const both = await Promise.all([send("chat"), send("chat")]);
    expect(both.map((r) => r.json().data.delivered)).toEqual([true, true]);
    expect(urgentChats()).toBe(1);
  });

  it("reports no delivery without a linked chat and delivers once one is linked", async () => {
    expect((await send("chat")).json()).toEqual({ ok: true, data: { delivered: false } });
    await link();
    expect((await send("chat")).json().data).toEqual({ delivered: true });
    expect(urgentChats()).toBe(1);
    expect(await listed()).toHaveLength(1);
  });

  it("reports no delivery when the chat refuses the message, and tries again", async () => {
    await link();
    await telegram.stop();
    expect((await send("chat")).json().data).toEqual({ delivered: false });
    expect((await send("chat")).json().data).toEqual({ delivered: false });
  });

  it("refuses a missing user, a bad body and a message that is not urgent", async () => {
    const anonymous = await app.inject({
      method: "POST",
      url: "/internal/messages",
      payload: { message: urgent(), channel: "web" },
    });
    expect(anonymous.statusCode).toBe(401);
    expect((await post("/internal/messages", { channel: "web" })).statusCode).toBe(400);
    expect((await send("web", urgent({ class: "timed" }))).statusCode).toBe(400);
    expect(await inbox.list("u1")).toEqual([]);
  });
});

describe("urgent message texts", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Record<string, string>;

  it.each(["vi", "en"])("notify renders monitor's %s texts as monitor words them", (locale) => {
    const own = read(`../src/locales/${locale}.json`);
    const theirs = Object.entries(read(`../../monitor/src/locales/${locale}.json`)).filter(
      ([key]) => key.startsWith("monitor.urgent."),
    );
    expect(theirs.length).toBeGreaterThan(0);
    for (const [key, text] of theirs) expect(own[key], key).toBe(text);
  });
});
