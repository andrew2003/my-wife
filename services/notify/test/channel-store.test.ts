import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { createDb } from "@my-wife/service-kit";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { createDrizzleChannelStores } from "../src/channels/drizzle-channel-store";
import { createChannelServices } from "../src/channels/wiring";
import { migrate } from "../src/migrate";
import {
  InteractionDiscordFake,
  APPLICATION_ID,
  slashCommand,
} from "./helpers/discord-interaction-fake";
import { WebhookTelegramFake } from "./helpers/telegram-webhook-fake";

const url = process.env.DATABASE_URL;
const KEY = Buffer.alloc(32, 5);
const TOKEN = "123456:SECRET-stored-bot-token";

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("channel stores (PostgreSQL)", () => {
  const clock = new SimClock("2026-12-15T00:00:00.000Z");
  const telegram = new WebhookTelegramFake({ clock, token: TOKEN });
  const discord = new InteractionDiscordFake({ clock, token: "SECRET-stored-discord-token" });

  let busDown = false;

  /** One service process: a fresh pool, fresh stores and a fresh app over the same database. */
  function start() {
    const handle = createDb(url!);
    const stores = createDrizzleChannelStores(handle.db);
    const app = createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      createChannelServices({
        secretKey: KEY,
        stores,
        telegramBaseUrl: telegram.url,
        discordBaseUrl: discord.url,
        publicBaseUrl: "https://app.example.test/api/notify",
        clock,
        publish: async () => {
          if (busDown) throw new Error("bus down");
        },
      }),
    );
    return { handle, app, stop: async () => void (await app.close(), await handle.close()) };
  }

  beforeAll(async () => {
    await telegram.start();
    await discord.start();
    const handle = createDb(url!);
    await handle.db.execute(sql.raw("DROP SCHEMA IF EXISTS notify CASCADE"));
    await migrate(handle.db);
    await expect(migrate(handle.db)).resolves.toEqual([]);
    await handle.close();
  });
  afterAll(async () => {
    await telegram.stop();
    await discord.stop();
  });

  it("keeps both bots and their links across a restart, tokens encrypted", async () => {
    const headers = { "x-user-id": "u1" };
    const first = start();
    await first.app.inject({
      method: "POST",
      url: "/channels/telegram",
      headers,
      payload: { botToken: TOKEN, botUsername: "fake_bot" },
    });
    await first.app.inject({
      method: "POST",
      url: new URL(telegram.webhookUrl!).pathname.replace("/api/notify", ""),
      headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
      payload: { message: { text: "/start", chat: { id: 5151, type: "private" } } },
    });
    const code = /\b\d{6}\b/.exec(telegram.lastBotMessage("5151")!.text!)![0];
    const connected = await first.app.inject({
      method: "POST",
      url: "/channels/discord",
      headers,
      payload: {
        botToken: discord.token,
        applicationId: APPLICATION_ID,
        publicKey: discord.publicKey,
      },
    });
    const path = new URL(connected.json().data.interactionsUrl).pathname.replace("/api/notify", "");
    await first.stop();

    // Restart between the code and its confirmation: the pending code survives too.
    const second = start();
    const confirmTelegram = await second.app.inject({
      method: "POST",
      url: "/channels/telegram/confirm",
      headers,
      payload: { code },
    });
    expect(confirmTelegram.statusCode).toBe(200);
    const signed = discord.signed(slashCommand("link", { channelId: "555" }));
    const reply = await second.app.inject({
      method: "POST",
      url: path,
      headers: signed.headers,
      payload: signed.payload,
    });
    const discordCode = /\b\d{6}\b/.exec(reply.json().data.content)![0];
    const confirmDiscord = await second.app.inject({
      method: "POST",
      url: "/channels/discord/confirm",
      headers,
      payload: { code: discordCode },
    });
    expect(confirmDiscord.statusCode).toBe(200);
    await second.stop();

    // The daily attempt budget survives new codes, new credentials and restarts.
    const budget = createDb(url!);
    const stores = createDrizzleChannelStores(budget.db);
    const at = clock.now();
    const before = await stores.telegram.countAttempt("u1", at);
    const record = (await stores.telegram.findByUser("u1"))!;
    await stores.telegram.save({
      userId: record.userId,
      username: record.username,
      sealedToken: record.sealedToken,
      secretIndex: record.secretIndex,
      codeHash: null,
      codeExpiresAt: null,
      codeChatId: null,
      codeAttempts: 0,
      createdAt: record.createdAt,
    });
    const after = await stores.telegram.countAttempt("u1", at);
    expect(after.windowAttempts).toBe(before.windowAttempts + 1);
    const nextDay = new Date(at.getTime() + 24 * 60 * 60_000);
    expect((await stores.telegram.countAttempt("u1", nextDay)).windowAttempts).toBe(1);
    await budget.close();

    const third = start();
    for (const channel of ["telegram", "discord"]) {
      const res = await third.app.inject({ method: "GET", url: `/channels/${channel}`, headers });
      expect(res.json().data).toMatchObject({ connected: true, linked: true });
      const other = await third.app.inject({
        method: "GET",
        url: `/channels/${channel}`,
        headers: { "x-user-id": "u2" },
      });
      expect(other.json().data).toMatchObject({ connected: false, linked: false });
    }
    const persisted: unknown[] = [];
    for (const table of ["telegram_bot", "discord_bot", "channel_link"]) {
      const rows = await third.handle.db.execute(sql.raw(`SELECT * FROM notify.${table}`));
      expect(rows.rows).toHaveLength(table === "channel_link" ? 2 : 1);
      persisted.push(...rows.rows);
    }
    const dump = JSON.stringify(persisted);
    expect(dump).not.toContain("SECRET-stored");
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(new URL(telegram.webhookUrl!).pathname.split("/").at(-1)!);
    await third.stop();
  });

  it("answers 503 and keeps the code usable when channel.linked cannot be published", async () => {
    const headers = { "x-user-id": "u3" };
    const service = start();
    await service.app.inject({
      method: "POST",
      url: "/channels/telegram",
      headers,
      payload: { botToken: TOKEN, botUsername: "fake_bot" },
    });
    await service.app.inject({
      method: "POST",
      url: new URL(telegram.webhookUrl!).pathname.replace("/api/notify", ""),
      headers: { "x-telegram-bot-api-secret-token": telegram.webhookSecretToken! },
      payload: { message: { text: "/start", chat: { id: 7373, type: "private" } } },
    });
    const code = /\b\d{6}\b/.exec(telegram.lastBotMessage("7373")!.text!)![0];
    const confirm = () =>
      service.app.inject({
        method: "POST",
        url: "/channels/telegram/confirm",
        headers,
        payload: { code },
      });
    const linked = async () =>
      (await service.app.inject({ method: "GET", url: "/channels/telegram", headers })).json().data
        .linked;

    busDown = true;
    const refused = await confirm();
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error.code).toBe("notify.event_unavailable");
    expect(await linked()).toBe(false);

    busDown = false;
    expect((await confirm()).statusCode).toBe(200);
    expect(await linked()).toBe(true);
    await service.stop();
  });
});
