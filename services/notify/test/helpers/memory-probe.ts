import { SimClock } from "@my-wife/test-kit";
import {
  InMemoryBotStore,
  createTelegramBotService,
  type TelegramBotService,
} from "../../src/channels/telegram-bots";
import { InMemoryChannelLinkStore } from "../../src/channels/channel-service";
import { seal, blindIndex } from "../../src/push/secret-box";
import { WebhookTelegramFake } from "./telegram-webhook-fake";

const KEY = Buffer.alloc(32, 9);
const mb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;

export interface MemoryReport {
  users: number;
  idleRssMb: number;
  deliveringRssMb: number;
  peakRssMb: number;
  /** Active libuv handles (sockets, timers) before seeding and after delivery. */
  handlesBefore: number;
  handlesAfter: number;
}

const handleCount = () =>
  (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles().length;

/**
 * Seeds `users` linked Telegram bots, records RSS idle, then delivers one message to every
 * user and records RSS again. Delivery goes through `channelFor`, which builds a channel per
 * call, so no client outlives a send.
 */
export async function measureNotifyMemory(users: number): Promise<MemoryReport> {
  const clock = new SimClock("2026-12-15T00:00:00.000Z");
  const fake = new WebhookTelegramFake({ clock, token: "123456:SECRET-user-bot-token" });
  await fake.start();
  const store = new InMemoryBotStore();
  const links = new InMemoryChannelLinkStore();
  const service: TelegramBotService = createTelegramBotService({
    store,
    links,
    secretKey: KEY,
    telegramBaseUrl: fake.url,
    publicBaseUrl: "https://notify.example.test",
    clock,
    publish: async () => {},
  });
  const handlesBefore = handleCount();
  for (let i = 0; i < users; i++) {
    const userId = `user-${i}`;
    store.save({
      userId,
      username: "fake_bot",
      sealedToken: seal(KEY, fake.token, userId),
      secretIndex: blindIndex(KEY, `secret-${i}`),
      codeHash: null,
      codeExpiresAt: null,
      codeChatId: null,
      codeAttempts: 0,
      createdAt: clock.now().toISOString(),
    });
    links.add({ userId, channel: "telegram", externalId: String(1000 + i) });
  }
  global.gc?.();
  const idle = process.memoryUsage().rss;
  let peak = idle;
  for (let i = 0; i < users; i++) {
    const channel = await service.channelFor(`user-${i}`);
    await channel!.send(String(1000 + i), {
      id: `m-${i}`,
      class: "timed",
      message: { key: "notify.channel_linked", params: {} },
      locale: "en",
      sourceService: "notify",
      isWakeUp: false,
      createdAt: clock.now().toISOString(),
    });
    if (i % 50 === 0) peak = Math.max(peak, process.memoryUsage().rss);
  }
  const delivering = process.memoryUsage().rss;
  peak = Math.max(peak, delivering);
  const handlesAfter = handleCount();
  await fake.stop();
  return {
    users,
    idleRssMb: mb(idle),
    deliveringRssMb: mb(delivering),
    peakRssMb: mb(peak),
    handlesBefore,
    handlesAfter,
  };
}
