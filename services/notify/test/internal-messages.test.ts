/** `POST /internal/messages`: monitor's urgent message (spec 21 section 3, spec 31 section 1). */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  SETTINGS,
  type EventEnvelope,
  type Locale,
  type OutboundMessage,
} from "@my-wife/contracts";
import { sendJson, SimClock, type RouteContext } from "@my-wife/test-kit";
import { createActionItemSettingsReader } from "../src/action-items/settings";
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
  refusing = false;

  protected override async handle(ctx: RouteContext): Promise<void> {
    if (ctx.url.pathname.endsWith("/sendMessage")) this.sentTexts.push(String(ctx.body?.text));
    if (this.refusing && ctx.url.pathname.endsWith("/sendMessage")) {
      return sendJson(ctx.res, 403, { ok: false, description: "bot was blocked" });
    }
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
let events: EventEnvelope[];
let settings: { deliveryRetries?: number; urgentMinGapMinutes?: number };
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  // 02:00 in the default time zone: inside the default quiet hours.
  clock = new SimClock("2026-12-21T19:00:00.000Z");
  telegram = new CountingTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await telegram.start();
  inbox = new InMemoryInbox();
  pushed = [];
  pushFails = false;
  events = [];
  settings = {};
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
    publish: async (event) => void events.push(event),
    dispatchSettings: { get: async () => settings },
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

const GAP_MS = SETTINGS["monitor.urgent_min_gap_minutes"].default * 60_000;
const second = () => urgent({ id: "urgent-t2" });
const delivered = async (channel: "web" | "chat", message = urgent()) =>
  (await send(channel, message)).json().data.delivered as boolean;

describe("the minimum gap between urgent messages", () => {
  it("does not send a second urgent message to the chat within the gap", async () => {
    await link();
    expect(await delivered("chat")).toBe(true);
    await clock.advanceBy(GAP_MS - 1_000);
    expect(await delivered("web", second())).toBe(true);
    expect(await delivered("chat", second())).toBe(false);
    expect(urgentChats()).toBe(1);
    // Still listed, and the first one is still reported as delivered.
    expect((await inbox.list("u1")).map((e) => e.message.id)).toContain("urgent-t2");
    expect(await delivered("chat")).toBe(true);
    await clock.advanceBy(1_000);
    expect(await delivered("chat", second())).toBe(true);
    expect(urgentChats()).toBe(2);
    expect(events.filter((e) => e.type === "notify.delivery_failed")).toEqual([]);
  });

  it("sends one of two different urgent messages asked at the same time", async () => {
    await link();
    const both = await Promise.all([delivered("chat"), delivered("chat", second())]);
    expect(both.sort()).toEqual([false, true]);
    expect(urgentChats()).toBe(1);
  });

  it("keeps a gap per user", async () => {
    await link();
    await delivered("chat");
    // u2 has no chat: refused for that reason alone, and u1 is unaffected.
    const res = await post(
      "/internal/messages",
      { message: urgent({ id: "urgent-u2" }), channel: "chat" },
      "u2",
    );
    expect(res.json().data).toEqual({ delivered: false });
    expect(urgentChats()).toBe(1);
  });

  it.each([
    { set: 2, applied: 2 },
    // monitor never applies a longer gap than the default (ADR 0147).
    { set: 60, applied: SETTINGS["monitor.urgent_min_gap_minutes"].default },
  ])("applies $applied minutes when the user set $set", async ({ set, applied }) => {
    settings = { urgentMinGapMinutes: set };
    await link();
    await delivered("chat");
    await clock.advanceBy(applied * 60_000 - 1_000);
    expect(await delivered("chat", second())).toBe(false);
    await clock.advanceBy(1_000);
    expect(await delivered("chat", second())).toBe(true);
  });

  it("reads the user's gap from the settings", async () => {
    const read = createActionItemSettingsReader("http://identity.test", async () =>
      Response.json({ data: { values: { "monitor.urgent_min_gap_minutes": 2 } } }),
    );
    expect(await read("u1")).toEqual({ urgentMinGapMinutes: 2 });
  });
});

describe("a chat that refuses an urgent message", () => {
  /** Time passes and the timer runs; nobody asks for the message. */
  const tick = async (seconds: number) => {
    await clock.advanceBy(seconds * 1000);
    await app.runNoticeRetries();
  };
  /** Time passes, the timer runs and monitor asks again. */
  const askAfter = async (seconds: number) => {
    await tick(seconds);
    return delivered("chat");
  };
  const failures = () => events.filter((e) => e.type === "notify.delivery_failed");

  it("retries with the backoff, then emits notify.delivery_failed once", async () => {
    await link();
    telegram.refusing = true;
    expect(await delivered("chat")).toBe(false);
    expect(urgentChats()).toBe(1);
    // monitor asks every few seconds: nothing is tried before the backoff has passed.
    await askAfter(29);
    expect(urgentChats()).toBe(1);
    await askAfter(1);
    expect(urgentChats()).toBe(2);
    await askAfter(119);
    expect(urgentChats()).toBe(2);
    await askAfter(1);
    expect(urgentChats()).toBe(3);
    expect(failures()).toEqual([]);
    await askAfter(600);
    expect(urgentChats()).toBe(4);
    expect(failures()).toMatchObject([
      { userId: "u1", payload: { messageId: "urgent-t1", channel: "telegram", attempts: 4 } },
    ]);
    telegram.refusing = false;
    expect(await askAfter(3600)).toBe(false);
    expect(urgentChats()).toBe(4);
    expect(failures()).toHaveLength(1);
    expect(await listed()).toHaveLength(1);
  });

  it("never sends from the timer once monitor stops asking", async () => {
    await link();
    telegram.refusing = true;
    await delivered("chat");
    telegram.refusing = false;
    // The ticket was answered, or its session is in a pause.
    for (let i = 0; i < 20; i++) await tick(60);
    expect(urgentChats()).toBe(1);
    expect(failures()).toMatchObject([{ payload: { messageId: "urgent-t1", attempts: 1 } }]);
    // Given up: the message is not tried again, and it took no place in the gap.
    expect(await delivered("chat")).toBe(false);
    expect(await delivered("chat", second())).toBe(true);
    expect(urgentChats()).toBe(2);
  });

  it("emits the failure when the ticket expires before the last retry", async () => {
    await link();
    telegram.refusing = true;
    await delivered("chat");
    // monitor asks until the ticket expires, 240 s after the chat stage starts by default.
    for (let asked = 5; asked <= 240; asked += 5) await askAfter(5);
    expect(urgentChats()).toBe(3);
    expect(failures()).toEqual([]);
    for (let i = 0; i < 15; i++) await tick(60);
    expect(urgentChats()).toBe(3);
    expect(failures()).toMatchObject([{ payload: { attempts: 3 } }]);
  });

  it("counts the retries the user set", async () => {
    settings = { deliveryRetries: 0 };
    await link();
    telegram.refusing = true;
    await delivered("chat");
    expect(failures()).toMatchObject([{ payload: { attempts: 1 } }]);
  });

  it("reports the delivery once a retry got through, without sending twice", async () => {
    await link();
    telegram.refusing = true;
    await delivered("chat");
    telegram.refusing = false;
    expect(await askAfter(30)).toBe(true);
    expect(await askAfter(600)).toBe(true);
    expect(urgentChats()).toBe(2);
    expect(failures()).toEqual([]);
  });

  it("does not count a refused message for the gap, and holds its retry for it", async () => {
    await link();
    telegram.refusing = true;
    await delivered("chat");
    telegram.refusing = false;
    expect(await delivered("chat", second())).toBe(true);
    // Due, asked for and held by the gap: not given up.
    for (let asked = 5; asked < GAP_MS / 1000; asked += 5) expect(await askAfter(5)).toBe(false);
    expect(urgentChats()).toBe(2);
    expect(await askAfter(5)).toBe(true);
    expect(urgentChats()).toBe(3);
    expect(failures()).toEqual([]);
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
