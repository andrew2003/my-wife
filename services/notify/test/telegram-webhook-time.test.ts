/**
 * The bot owner can read the webhook URL, so only a header secret they cannot derive from it
 * makes the message time of an update believable (#1471).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryChannelLinkStore } from "../src/channels/channel-service";
import { createTelegramBotService, InMemoryBotStore } from "../src/channels/telegram-bots";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const NOW = "2026-11-02T08:00:00.000Z";
const BACKDATED = "2026-11-02T06:00:00.000Z";

let telegram: WebhookTelegramFake;

beforeEach(async () => {
  telegram = new WebhookTelegramFake({ token: "123456:fake" });
  await telegram.start();
});
afterEach(async () => {
  await telegram.stop();
});

async function setup() {
  const links = new InMemoryChannelLinkStore();
  const updates: unknown[] = [];
  const bots = createTelegramBotService({
    store: new InMemoryBotStore(),
    links,
    secretKey: Buffer.alloc(32, 1),
    telegramBaseUrl: telegram.url,
    publicBaseUrl: "https://notify.test",
    clock: { now: () => new Date(NOW) },
    publish: async () => {},
    onLinkedUpdate: async (_userId, update) => void updates.push(update),
  });
  await bots.connect("u1", { botToken: telegram.token, botUsername: "fake_bot" });
  links.add({ userId: "u1", channel: "telegram", externalId: "7" });
  const pathSecret = new URL(telegram.webhookUrl!).pathname.split("/").at(-1)!;

  const sentAtOfPhoto = async (headerSecret: string) => {
    const date = Date.parse(BACKDATED) / 1000;
    const update = {
      update_id: 1,
      message: { message_id: 1, date, chat: { id: 7 }, photo: [{ file_id: "f" }] },
    };
    expect(await bots.handleWebhook(pathSecret, update, headerSecret)).toBe(true);
    const reply = await (await bots.channelFor("u1"))!.parseReply(updates.at(-1));
    return reply?.sentAt;
  };
  return { bots, pathSecret, sentAtOfPhoto };
}

describe("the message time of a Telegram webhook update", () => {
  it("registers a header secret that the URL does not give away", async () => {
    const { pathSecret } = await setup();
    expect(telegram.webhookSecretToken).toMatch(/^[A-Za-z0-9_-]{32,256}$/);
    expect(telegram.webhookSecretToken).not.toBe(pathSecret);
    expect(telegram.webhookUrl).not.toContain(telegram.webhookSecretToken!);
  });

  it("is believed with the registered header secret", async () => {
    const { sentAtOfPhoto } = await setup();
    expect(await sentAtOfPhoto(telegram.webhookSecretToken!)).toBe(BACKDATED);
  });

  it("is never believed with the URL secret, which older registrations still send", async () => {
    const { sentAtOfPhoto, pathSecret } = await setup();
    expect(await sentAtOfPhoto(pathSecret)).toBe(NOW);
  });

  it("still refuses any other header", async () => {
    const { bots, pathSecret } = await setup();
    expect(await bots.handleWebhook(pathSecret, {}, "wrong")).toBe(false);
    expect(await bots.handleWebhook(pathSecret, {})).toBe(false);
  });
});
