import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { notifyEvents, type ChatChannel, type Locale } from "@my-wife/contracts";
import { blindIndex, open, seal } from "../push/secret-box";
import type { ChannelLinkStore, PublishedEvent } from "./channel-service";
import { callTelegramApi, createTelegramChannel } from "./telegram";

/** Stored record of one user's bot. The token and the webhook secret are never kept in clear. */
export interface BotRecord {
  userId: string;
  username: string;
  /** AES-256-GCM sealed bot token. */
  sealedToken: string;
  /** Keyed hash of the secret path segment of the webhook URL. */
  secretIndex: string;
  /** Hash of the pending six-digit code; null once used. */
  codeHash: string | null;
  codeExpiresAt: string | null;
  createdAt: string;
}

export interface BotStore {
  save(record: BotRecord): void;
  findByUser(userId: string): BotRecord | undefined;
  findBySecretIndex(index: string): BotRecord | undefined;
}

export class InMemoryBotStore implements BotStore {
  private records = new Map<string, BotRecord>();
  save(record: BotRecord) {
    this.records.set(record.userId, record);
  }
  findByUser(userId: string) {
    return this.records.get(userId);
  }
  findBySecretIndex(index: string) {
    return [...this.records.values()].find((r) => r.secretIndex === index);
  }
  /** Test helper: everything as persisted. */
  dump() {
    return [...this.records.values()];
  }
}

export interface TelegramBotServiceDeps {
  store: BotStore;
  links: ChannelLinkStore;
  /** 32-byte AES-256-GCM key (ADR 0022). */
  secretKey: Buffer;
  /** Bot API origin; `https://api.telegram.org` in production. */
  telegramBaseUrl: string;
  /** Public origin of this service; the webhook URL is `<origin>/webhooks/telegram/<secret>`. */
  publicBaseUrl: string;
  clock: { now(): Date };
  publish: (event: PublishedEvent) => Promise<void>;
  /** Hands updates of already linked chats to the shared channel handling. */
  onLinkedUpdate?: (userId: string, update: unknown) => Promise<void>;
  /** Log sink; never receives tokens, codes or webhook secrets. */
  log?: (line: string) => void;
  /** Language of the confirmation message; the product default is Vietnamese. */
  locale?: Locale;
  /** How long a link code stays valid. Default 15 minutes. */
  linkCodeTtlMinutes?: number;
}

export interface ConnectResult {
  botUsername: string;
  code: string;
  expiresAt: string;
}

export interface BotStatus {
  connected: boolean;
  linked: boolean;
  botUsername: string | null;
}

export class InvalidBotCredentialError extends Error {}

export interface TelegramBotService {
  /** Validates the credentials, registers the webhook and starts a link code. */
  connect(userId: string, input: { botToken: string; botUsername: string }): Promise<ConnectResult>;
  /** Handles one update posted to the user's webhook; returns false for an unknown secret. */
  handleWebhook(secret: string, update: unknown): Promise<boolean>;
  status(userId: string): BotStatus;
  /** A channel bound to the decrypted token, built per call; no long-lived client per user. */
  channelFor(userId: string): Promise<ChatChannel | undefined>;
}

const DEFAULT_CODE_TTL_MINUTES = 15;
const CODE_PATTERN = /^\d{6}$/;
const TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]+$/;

const hash = (value: string) => createHash("sha256").update(value).digest();

export function createTelegramBotService(deps: TelegramBotServiceDeps): TelegramBotService {
  const log = deps.log ?? (() => {});
  const ttlMs = (deps.linkCodeTtlMinutes ?? DEFAULT_CODE_TTL_MINUTES) * 60_000;

  const channelOf = (record: BotRecord) =>
    createTelegramChannel({
      baseUrl: deps.telegramBaseUrl,
      token: open(deps.secretKey, record.sealedToken, record.userId),
      clock: deps.clock,
    });

  const codeMatches = (record: BotRecord, text: string): boolean => {
    if (!record.codeHash || !record.codeExpiresAt || !CODE_PATTERN.test(text)) return false;
    if (deps.clock.now().getTime() >= Date.parse(record.codeExpiresAt)) return false;
    return timingSafeEqual(hash(text), Buffer.from(record.codeHash, "hex"));
  };

  return {
    async connect(userId, input) {
      const username = input.botUsername.replace(/^@/, "");
      if (!TOKEN_PATTERN.test(input.botToken) || username === "") {
        throw new InvalidBotCredentialError("invalid bot credentials");
      }
      try {
        const me = await callTelegramApi(deps.telegramBaseUrl, input.botToken, "getMe", {});
        if (String(me?.result?.username ?? "").toLowerCase() !== username.toLowerCase()) {
          throw new InvalidBotCredentialError("bot username does not match the token");
        }
        const secret = randomBytes(32).toString("base64url");
        await callTelegramApi(deps.telegramBaseUrl, input.botToken, "setWebhook", {
          url: `${deps.publicBaseUrl}/webhooks/telegram/${secret}`,
          secret_token: secret,
          allowed_updates: ["message", "callback_query"],
        });
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        const expiresAt = new Date(deps.clock.now().getTime() + ttlMs).toISOString();
        deps.store.save({
          userId,
          username,
          sealedToken: seal(deps.secretKey, input.botToken, userId),
          secretIndex: blindIndex(deps.secretKey, secret),
          codeHash: hash(code).toString("hex"),
          codeExpiresAt: expiresAt,
          createdAt: deps.clock.now().toISOString(),
        });
        log(`telegram bot connected for user ${userId}; waiting for the link code`);
        return { botUsername: username, code, expiresAt };
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) throw err;
        throw new InvalidBotCredentialError("telegram rejected the bot credentials");
      }
    },

    async handleWebhook(secret, update) {
      const record = deps.store.findBySecretIndex(blindIndex(deps.secretKey, secret));
      if (!record) return false;
      const text = (update as { message?: { text?: unknown } } | null)?.message?.text;
      const isCode = typeof text === "string" && codeMatches(record, text.trim());
      // A live code relinks even when the user is already linked (reconnect with a new bot).
      if (!isCode) {
        if (deps.links.findByUser(record.userId, "telegram")) {
          await deps.onLinkedUpdate?.(record.userId, update);
        }
        return true;
      }
      const code = (text as string).trim();

      const channel = channelOf(record);
      const { externalId } = await channel.link(code, update);
      deps.store.save({ ...record, codeHash: null, codeExpiresAt: null });
      deps.links.add({ userId: record.userId, channel: "telegram", externalId });
      await deps.publish({
        name: "channel.linked",
        payload: notifyEvents["channel.linked"].parse({ channel: "telegram" }),
        context: { channel: "telegram", externalId, userId: record.userId },
      });
      await channel.send(externalId, {
        id: `channel-linked-${record.userId}`,
        class: "timed",
        message: { key: "notify.channel_linked", params: {} },
        locale: deps.locale ?? "vi",
        sourceService: "notify",
        isWakeUp: false,
        createdAt: deps.clock.now().toISOString(),
      });
      log(`telegram channel linked for user ${record.userId}`);
      return true;
    },

    status(userId) {
      const record = deps.store.findByUser(userId);
      return {
        connected: record !== undefined,
        linked: deps.links.findByUser(userId, "telegram") !== undefined,
        botUsername: record?.username ?? null,
      };
    },

    async channelFor(userId) {
      const record = deps.store.findByUser(userId);
      return record ? channelOf(record) : undefined;
    },
  };
}
