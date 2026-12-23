/**
 * `POST /internal/fault-questions` (MW-707): `rules` asks for the reason of a routine fault.
 * `delivered` is the proof of asking, so it is true only once the chat took the message.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { Locale, OutboundMessage } from "@my-wife/contracts";
import { sendJson, SimClock, type RouteContext } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import type { PushService } from "../src/push/push-service";
import { renderMessage } from "../src/i18n";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

class CountingTelegramFake extends WebhookTelegramFake {
  readonly sentTexts: string[] = [];
  refusing = false;

  protected override async handle(ctx: RouteContext): Promise<void> {
    if (ctx.url.pathname.endsWith("/sendMessage")) {
      if (this.refusing)
        return sendJson(ctx.res, 403, { ok: false, description: "bot was blocked" });
      this.sentTexts.push(String(ctx.body?.text));
    }
    return super.handle(ctx);
  }
}

const CHAT = "5151";

let clock: SimClock;
let telegram: CountingTelegramFake;
let inbox: InMemoryInbox;
let pushed: string[];
let settingsFail: boolean;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  // 09:00 in the default time zone: outside the default quiet hours.
  clock = new SimClock("2026-12-21T02:00:00.000Z");
  telegram = new CountingTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await telegram.start();
  inbox = new InMemoryInbox();
  pushed = [];
  settingsFail = false;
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
    push: {
      publicKey: "k",
      send: async (_userId: string, m: OutboundMessage) => {
        pushed.push(m.id);
        return { delivered: 1, removed: 0, failed: 0, skipped: false };
      },
    } as unknown as PushService,
    userLocale: async (): Promise<Locale> => "en",
    now: () => clock.now(),
    dispatchSettings: {
      get: async () => {
        if (settingsFail) throw new Error("identity down");
        return {};
      },
    },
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
  telegram.sentTexts.length = 0;
}

const question = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: "fault-question-f1",
  class: "timed",
  message: {
    key: "rules.question.wake_late",
    // 06:00 on 21 December in the default time zone.
    params: { occurredAt: "2026-12-20T23:00:00.000Z" },
  },
  locale: "vi",
  sourceService: "rules",
  isWakeUp: false,
  createdAt: clock.now().toISOString(),
  ...over,
});
const ask = async (message = question()) =>
  (await post("/internal/fault-questions", { message })).json().data.delivered as boolean;
const listed = async () =>
  (await inbox.list("u1")).filter((e) => e.message.id === "fault-question-f1");
const questionsSent = () => telegram.sentTexts.length;

describe("POST /internal/fault-questions", () => {
  it("sends the question in the user's language and time, once per id", async () => {
    await link();
    expect(await ask()).toBe(true);
    expect(await ask()).toBe(true);
    expect(telegram.sentTexts).toEqual([
      renderMessage(
        { key: "rules.question.wake_late", params: { date: "2026-12-21", time: "06:00" } },
        "en",
      ),
    ]);
    expect(telegram.sentTexts[0]).toContain("06:00");
    expect(await listed()).toHaveLength(1);
    expect(pushed).toEqual([]);
  });

  it("sends one chat message for two requests at the same time", async () => {
    await link();
    expect(await Promise.all([ask(), ask()])).toEqual([true, true]);
    expect(questionsSent()).toBe(1);
  });

  it("is held by quiet hours and sent after them", async () => {
    await link();
    // 23:30 in the default time zone.
    await clock.advanceBy((14 * 60 + 30) * 60_000);
    expect(await ask()).toBe(false);
    expect(questionsSent()).toBe(0);
    await clock.advanceBy(10 * 60 * 60_000);
    expect(await ask()).toBe(true);
    expect(questionsSent()).toBe(1);
    expect(await listed()).toHaveLength(1);
  });

  it("is not sent while quiet hours cannot be read", async () => {
    await link();
    settingsFail = true;
    expect(await ask()).toBe(false);
    expect(questionsSent()).toBe(0);
  });

  it("is no proof when only listed in Messages, and is delivered once a chat is linked", async () => {
    expect(await ask()).toBe(false);
    expect(await listed()).toHaveLength(1);
    await link();
    expect(await ask()).toBe(true);
    expect(questionsSent()).toBe(1);
    expect(await listed()).toHaveLength(1);
  });

  it("is no proof when the chat refuses it, and is tried again after the backoff", async () => {
    await link();
    telegram.refusing = true;
    expect(await ask()).toBe(false);
    telegram.refusing = false;
    expect(await ask()).toBe(false);
    await clock.advanceBy(30_000);
    expect(await ask()).toBe(true);
    expect(questionsSent()).toBe(1);
  });

  it("refuses a missing user and anything but a timed fault question", async () => {
    const anonymous = await app.inject({
      method: "POST",
      url: "/internal/fault-questions",
      payload: { message: question() },
    });
    expect(anonymous.statusCode).toBe(401);
    for (const bad of [
      question({ class: "urgent" }),
      question({ isWakeUp: true }),
      question({ id: "other-1" }),
    ]) {
      expect((await post("/internal/fault-questions", { message: bad })).statusCode).toBe(400);
    }
    expect(await inbox.list("u1")).toEqual([]);
  });

  it.each(["en", "vi"] as const)("has a %s text for every routine fault", (locale) => {
    for (const type of ["wake_late", "bedtime_missed", "routine_missed"]) {
      const key = `rules.question.${type}`;
      expect(renderMessage({ key, params: {} }, locale)).not.toBe(key);
    }
  });
});
