/** What the chat says when a wake photo does not get through (#1453). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { MessageRef } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { InMemoryChannelLinkStore, type PhotoHandoff } from "../src/channels/channel-service";
import { MAX_PHOTO_BYTES } from "../src/channels/photo-download";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { renderMessage } from "../src/i18n";
import { UserToldError } from "../src/wake/wake-photo";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const CHAT = "5151";
const CID = "7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11";

let telegram: WebhookTelegramFake;
let app: ReturnType<typeof createApp>;
let outcome: () => Promise<MessageRef | undefined>;
let lookup: () => Promise<string | null>;
let handed: PhotoHandoff[];

beforeEach(async () => {
  const clock = new SimClock("2026-11-23T23:00:00.000Z");
  telegram = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await telegram.start();
  outcome = async () => undefined;
  lookup = async () => CID;
  handed = [];
  app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    telegramBots: createTelegramBotService({
      links: new InMemoryChannelLinkStore(),
      store: new InMemoryBotStore(),
      secretKey: Buffer.alloc(32, 5),
      publicBaseUrl: "https://notify.example.test",
      telegramBaseUrl: telegram.url,
      clock,
      publish: async () => {},
    }),
    inbox: new InMemoryInbox(),
    userLocale: async () => "vi",
    now: () => clock.now(),
    openWakeChallenge: () => lookup(),
    wakePhotos: (photo) => {
      handed.push({ ...photo, bytes: photo.bytes.slice() });
      return outcome();
    },
  });
});
afterEach(async () => {
  await app.close();
  await telegram.stop();
});

const post = (url: string, payload: object) =>
  app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });

async function webhook() {
  const res = await fetch(`${telegram.url}/bot${telegram.token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const updates = ((await res.json()) as { result: unknown[] }).result;
  return app.inject({
    method: "POST",
    url: new URL(telegram.webhookUrl!).pathname,
    headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
    payload: updates.at(-1) as object,
  });
}

async function sendPhoto(bytes = new Uint8Array([1, 2, 3])) {
  await post("/channels/telegram", { botToken: telegram.token, botUsername: "fake_bot" });
  telegram.injectText(CHAT, "/start");
  await webhook();
  const code = /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)!.text)![0];
  await post("/channels/telegram/confirm", { code });
  const before = telegram.botMessages(CHAT).length;
  telegram.injectPhoto(CHAT, bytes);
  expect((await webhook()).statusCode).toBe(200);
  return telegram
    .botMessages(CHAT)
    .slice(before)
    .map((m) => m.text);
}

const vi = (key: string) => renderMessage({ key, params: {} }, "vi");
const fail = async () => {
  throw new Error("down");
};

describe("a wake photo that does not get through", () => {
  it("asks for the photo again when the hand-off fails", async () => {
    outcome = fail;
    expect(await sendPhoto()).toEqual([vi("routine.wake_photo_resend")]);
  });

  it("asks for the photo again when the open challenge cannot be read", async () => {
    lookup = fail;
    expect(await sendPhoto()).toEqual([vi("routine.wake_photo_resend")]);
  });

  it("does not ask twice when schedule already did", async () => {
    outcome = async () => {
      throw new UserToldError(new Error("down"));
    };
    expect(await sendPhoto()).toEqual([]);
  });

  it("says why the photo was refused", async () => {
    outcome = async () => ({ key: "routine.wake_photo_limit", params: {} });
    expect(await sendPhoto()).toEqual([vi("routine.wake_photo_limit")]);
  });

  it("hands over a photo above the download cap without its bytes, marked too large", async () => {
    await sendPhoto(new Uint8Array(MAX_PHOTO_BYTES + 1));
    expect(handed).toMatchObject([{ tooLarge: true, bytes: new Uint8Array() }]);
  });
});
