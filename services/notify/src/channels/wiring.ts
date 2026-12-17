/** Builds the two per-user bot services a host mounts (main.ts and the dev runner). */
import { randomUUID } from "node:crypto";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryChannelLinkStore, type ChannelLinkStore } from "./channel-service";
import { createDiscordBotService, InMemoryDiscordBotStore } from "./discord-bots";
import type { DiscordBotStore } from "./discord-bots";
import { createTelegramBotService, InMemoryBotStore, type BotStore } from "./telegram-bots";

export interface ChannelServicesOptions {
  /** 32-byte key that seals bot tokens (`SECRETS_MASTER_KEY`). */
  secretKey: Buffer;
  /** Public origin and path the webhooks are reached at, for example `<web>/api/notify`. */
  publicBaseUrl: string;
  clock: { now(): Date };
  /** Sends the event to the bus. */
  publish: (event: EventEnvelope) => Promise<void>;
  /** Defaults to memory, which forgets everything on a restart. */
  stores?: { telegram: BotStore; discord: DiscordBotStore; links: ChannelLinkStore };
  /** Overridden by tests with the emulated servers. */
  telegramBaseUrl?: string;
  discordBaseUrl?: string;
  locale?: "vi" | "en";
  log?: (line: string) => void;
}

export function createChannelServices(options: ChannelServicesOptions) {
  const { stores, publish, clock, ...rest } = options;
  const links = stores?.links ?? new InMemoryChannelLinkStore();
  const shared = {
    ...rest,
    clock,
    links,
    publish: async (event: {
      name: string;
      payload: unknown;
      context?: { userId: string };
    }): Promise<void> => {
      await publish({
        id: randomUUID(),
        type: event.name,
        occurredAt: clock.now().toISOString(),
        userId: event.context!.userId,
        schemaVersion: 1,
        payload: event.payload,
      } as EventEnvelope);
    },
  };
  return {
    telegramBots: createTelegramBotService({
      ...shared,
      store: stores?.telegram ?? new InMemoryBotStore(),
      telegramBaseUrl: options.telegramBaseUrl ?? "https://api.telegram.org",
    }),
    discordBots: createDiscordBotService({
      ...shared,
      store: stores?.discord ?? new InMemoryDiscordBotStore(),
      discordBaseUrl: options.discordBaseUrl ?? "https://discord.com",
    }),
  };
}

/** `SECRETS_MASTER_KEY` decoded; undefined when it is not set. */
export function channelSecretKey(masterKey: string | undefined): Buffer | undefined {
  if (!masterKey) return undefined;
  const key = Buffer.from(masterKey, "base64");
  if (key.length !== 32) throw new Error("SECRETS_MASTER_KEY must be 32 bytes, base64 encoded");
  return key;
}

export const webhookBaseUrl = (webUrl: string | undefined) =>
  `${(webUrl || "http://localhost:3100").replace(/\/+$/, "")}/api/notify`;
