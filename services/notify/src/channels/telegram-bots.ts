import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ChatChannel, Locale, OutboundMessage, Question } from "@my-wife/contracts";
import { blindIndex, open, seal } from "../push/secret-box";
import type { ChannelLinkStore, PublishedEvent } from "./channel-service";
import {
  confirmLinkCode,
  newLinkCode,
  nextAttemptWindow,
  NO_PENDING_CODE,
  type AttemptWindow,
  type PendingCode,
  type PendingCodeStore,
} from "./link-code";
import { callTelegramApi, createTelegramChannel } from "./telegram";

/** Stored record of one user's bot. The token and the webhook secret are never kept in clear. */
export interface BotRecord extends PendingCode {
  userId: string;
  username: string;
  /** AES-256-GCM sealed bot token. */
  sealedToken: string;
  /** Keyed hash of the secret path segment of the webhook URL. */
  secretIndex: string;
  createdAt: string;
}

export interface BotStore extends PendingCodeStore {
  save(record: BotRecord): void | Promise<void>;
  findByUser(userId: string): BotRecord | undefined | Promise<BotRecord | undefined>;
  findBySecretIndex(index: string): BotRecord | undefined | Promise<BotRecord | undefined>;
}

export class InMemoryBotStore implements BotStore {
  private records = new Map<string, BotRecord>();
  private windows = new Map<string, AttemptWindow>();
  save(record: BotRecord) {
    this.records.set(record.userId, record);
  }
  findByUser(userId: string) {
    return this.records.get(userId);
  }
  findBySecretIndex(index: string) {
    return [...this.records.values()].find((r) => r.secretIndex === index);
  }
  setCode(userId: string, pending: PendingCode) {
    const record = this.records.get(userId);
    if (record) this.records.set(userId, { ...record, ...pending });
  }
  countAttempt(userId: string, now: Date) {
    const record = this.records.get(userId);
    if (!record) return { codeAttempts: 0, windowAttempts: 0 };
    const window = nextAttemptWindow(this.windows.get(userId), now);
    this.windows.set(userId, window);
    const codeAttempts = record.codeAttempts + 1;
    this.records.set(userId, { ...record, codeAttempts });
    return { codeAttempts, windowAttempts: window.attempts };
  }
  claimCode(userId: string, codeHash: string) {
    if (this.records.get(userId)?.codeHash !== codeHash) return false;
    this.setCode(userId, NO_PENDING_CODE);
    return true;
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
  /** Confirmations allowed per code before it is locked. Default 5. */
  linkCodeMaxAttempts?: number;
}

export interface ConnectResult {
  botUsername: string;
}

export interface BotStatus {
  connected: boolean;
  linked: boolean;
  botUsername: string | null;
}

export class InvalidBotCredentialError extends Error {}

export interface TelegramBotService {
  /** Validates the credentials and registers the webhook; any earlier link is dropped. */
  connect(userId: string, input: { botToken: string; botUsername: string }): Promise<ConnectResult>;
  /**
   * Handles one update posted to the user's webhook; returns false for an unknown secret or a
   * wrong `X-Telegram-Bot-Api-Secret-Token`. The message time of an update is kept only with
   * the header secret the URL does not give away.
   */
  handleWebhook(secret: string, update: unknown, secretToken?: string): Promise<boolean>;
  /** Confirms the code the bot sent; throws `LinkCodeError` when it is refused. */
  confirm(userId: string, code: string): Promise<void>;
  status(userId: string): Promise<BotStatus>;
  /** A channel bound to the decrypted token, built per call; no long-lived client per user. */
  channelFor(userId: string): Promise<ChatChannel | undefined>;
  /** The chat id the user linked, or undefined when no chat is linked. */
  linkedChatId(userId: string): Promise<string | undefined>;
  /** Sends a message, with quick-reply buttons for a question, to the linked chat; false when there is none. */
  deliver(userId: string, message: OutboundMessage, question?: Question): Promise<boolean>;
  /** Adds a handler for updates of linked chats, next to `onLinkedUpdate`. */
  onLinkedUpdate(handler: (userId: string, update: unknown) => Promise<void>): void;
}

const TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]+$/;
const START_PATTERN = /^\/start(\s|$)/;

const sameText = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The update without `message.date`, so that its time is the time we received it. */
function withoutMessageTime(update: unknown): unknown {
  const message = (update as { message?: unknown } | null)?.message;
  if (typeof message !== "object" || message === null) return update;
  return { ...(update as object), message: { ...message, date: undefined } };
}

export function createTelegramBotService(deps: TelegramBotServiceDeps): TelegramBotService {
  const log = deps.log ?? (() => {});
  /**
   * The `secret_token` of a webhook. The bot owner can read the URL with `getWebhookInfo`, so
   * this needs our key to derive from its path secret.
   */
  const headerSecretOf = (pathSecret: string) =>
    blindIndex(deps.secretKey, `telegram-webhook-header:${pathSecret}`);
  /** Open photo requests per user; they must outlive the channel instances built per call. */
  const challengesByUser = new Map<string, Map<string, string>>();
  const challengesOf = (userId: string) => {
    let map = challengesByUser.get(userId);
    if (!map) challengesByUser.set(userId, (map = new Map()));
    return map;
  };
  const channelOf = (record: BotRecord) =>
    createTelegramChannel({
      baseUrl: deps.telegramBaseUrl,
      token: open(deps.secretKey, record.sealedToken, record.userId),
      clock: deps.clock,
      challenges: challengesOf(record.userId),
    });

  const message = (record: BotRecord, key: string, params: Record<string, string> = {}) => ({
    id: `channel-link-${record.userId}`,
    class: "timed" as const,
    message: { key, params },
    locale: deps.locale ?? ("vi" as const),
    sourceService: "notify" as const,
    isWakeUp: false,
    createdAt: deps.clock.now().toISOString(),
  });

  const linkedHandlers: Array<(userId: string, update: unknown) => Promise<void>> = [];
  const forwardLinked = async (userId: string, update: unknown) => {
    await deps.onLinkedUpdate?.(userId, update);
    for (const handler of linkedHandlers) await handler(userId, update);
  };

  return {
    async linkedChatId(userId) {
      return (await deps.links.findByUser(userId, "telegram"))?.externalId;
    },
    async deliver(userId, message, question) {
      const record = await deps.store.findByUser(userId);
      const target = await this.linkedChatId(userId);
      if (!record || target === undefined) return false;
      const channel = channelOf(record);
      await (question
        ? channel.sendQuestion(target, message, question)
        : channel.send(target, message));
      return true;
    },
    onLinkedUpdate(handler) {
      linkedHandlers.push(handler);
    },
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
          secret_token: headerSecretOf(secret),
          allowed_updates: ["message", "callback_query"],
        });
        await deps.links.remove(userId, "telegram");
        await deps.store.save({
          userId,
          username,
          sealedToken: seal(deps.secretKey, input.botToken, userId),
          secretIndex: blindIndex(deps.secretKey, secret),
          ...NO_PENDING_CODE,
          createdAt: deps.clock.now().toISOString(),
        });
        log(`telegram bot connected for user ${userId}; waiting for the user to press Start`);
        return { botUsername: username };
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) throw err;
        throw new InvalidBotCredentialError("telegram rejected the bot credentials");
      }
    },

    async handleWebhook(secret, received, secretToken) {
      if (secretToken === undefined) return false;
      const trusted = sameText(secretToken, headerSecretOf(secret));
      // Bots connected earlier send the path secret, which the owner knows: a request with it
      // may be made up, its message time included.
      if (!trusted && !sameText(secretToken, secret)) return false;
      const update = trusted ? received : withoutMessageTime(received);
      const record = await deps.store.findBySecretIndex(blindIndex(deps.secretKey, secret));
      if (!record) return false;
      const incoming = (
        update as { message?: { text?: unknown; chat?: { id?: unknown; type?: unknown } } } | null
      )?.message;
      const start =
        typeof incoming?.text === "string" &&
        START_PATTERN.test(incoming.text) &&
        incoming.chat?.type === "private";
      if (!start) {
        if (await deps.links.findByUser(record.userId, "telegram")) {
          await forwardLinked(record.userId, update);
        }
        return true;
      }
      const chatId = String(incoming.chat!.id);
      const { code, pending } = newLinkCode(
        deps.secretKey,
        record.userId,
        chatId,
        deps.clock.now(),
        deps.linkCodeTtlMinutes,
      );
      // Stored before it is sent, so the code is valid the moment the user reads it.
      await deps.store.setCode(record.userId, pending);
      await channelOf(record).send(chatId, message(record, "notify.link_code", { code }));
      log(`telegram link code sent for user ${record.userId}`);
      return true;
    },

    async confirm(userId, code) {
      const record = await deps.store.findByUser(userId);
      const externalId = await confirmLinkCode({
        channel: "telegram",
        userId,
        code,
        pending: record,
        store: deps.store,
        links: deps.links,
        secretKey: deps.secretKey,
        now: deps.clock.now(),
        maxAttempts: deps.linkCodeMaxAttempts,
        publish: deps.publish,
      });
      log(`telegram channel linked for user ${userId}`);
      try {
        await channelOf(record!).send(externalId, message(record!, "notify.channel_linked"));
      } catch {
        log(`telegram confirmation message failed for user ${userId}`);
      }
    },

    async status(userId) {
      const record = await deps.store.findByUser(userId);
      return {
        connected: record !== undefined,
        linked: (await deps.links.findByUser(userId, "telegram")) !== undefined,
        botUsername: record?.username ?? null,
      };
    },

    async channelFor(userId) {
      const record = await deps.store.findByUser(userId);
      return record ? channelOf(record) : undefined;
    },
  };
}
