import { createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import type { ChatChannel, Locale, OutboundMessage, Question } from "@my-wife/contracts";
import { fetchWithPolicy } from "@my-wife/service-kit";
import { renderMessage } from "../i18n";
import { blindIndex, open, seal } from "../push/secret-box";
import type { ChannelLinkStore, PublishedEvent } from "./channel-service";
import {
  INTERACTION_COMMAND,
  INTERACTION_COMPONENT,
  INTERACTION_PING,
  LINK_COMMAND,
  CHAT_COMMAND,
  CHAT_MESSAGE_OPTION,
  PHOTO_COMMAND,
  PHOTO_FILE_OPTION,
  createDiscordChannel,
  type DiscordApplicationCommand,
} from "./discord";
import {
  confirmLinkCode,
  newLinkCode,
  nextAttemptWindow,
  NO_PENDING_CODE,
  type AttemptWindow,
  type PendingCode,
  type PendingCodeStore,
} from "./link-code";
import { InvalidBotCredentialError } from "./telegram-bots";

export { InvalidBotCredentialError };

/** Stored record of one user's Discord bot. The token and the webhook secret are never kept in clear. */
export interface DiscordBotRecord extends PendingCode {
  userId: string;
  applicationId: string;
  /** Ed25519 public key (hex) of the application; public, used to verify interactions. */
  publicKey: string;
  /** AES-256-GCM sealed bot token. */
  sealedToken: string;
  /** Keyed hash of the secret path segment of the interactions URL. */
  secretIndex: string;
  createdAt: string;
}

export interface DiscordBotStore extends PendingCodeStore {
  save(record: DiscordBotRecord): void | Promise<void>;
  findByUser(userId: string): DiscordBotRecord | undefined | Promise<DiscordBotRecord | undefined>;
  findBySecretIndex(
    index: string,
  ): DiscordBotRecord | undefined | Promise<DiscordBotRecord | undefined>;
}

export class InMemoryDiscordBotStore implements DiscordBotStore {
  private records = new Map<string, DiscordBotRecord>();
  private windows = new Map<string, AttemptWindow>();
  save(record: DiscordBotRecord) {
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

export interface DiscordBotServiceDeps {
  store: DiscordBotStore;
  links: ChannelLinkStore;
  /** 32-byte AES-256-GCM key (ADR 0022). */
  secretKey: Buffer;
  /** Discord origin; `https://discord.com` in production. */
  discordBaseUrl: string;
  /** Public origin of this service; the interactions URL is `<origin>/webhooks/discord/<secret>`. */
  publicBaseUrl: string;
  clock: { now(): Date };
  publish: (event: PublishedEvent) => Promise<void>;
  /** Hands interactions of already linked chats to the shared channel handling. */
  onLinkedUpdate?: (userId: string, interaction: unknown) => Promise<void>;
  /** Log sink; never receives tokens, codes or webhook secrets. */
  log?: (line: string) => void;
  /** Language of the bot's replies; the product default is Vietnamese. */
  locale?: Locale;
  /** How long a link code stays valid. Default 15 minutes. */
  linkCodeTtlMinutes?: number;
  /** Confirmations allowed per code before it is locked. Default 5. */
  linkCodeMaxAttempts?: number;
  /** How far a signed timestamp may be from now before the request is refused. Default 5 minutes. */
  signatureToleranceSeconds?: number;
}

export interface DiscordConnectResult {
  /** Paste this as the "Interactions Endpoint URL" of the application. */
  interactionsUrl: string;
  applicationId: string;
}

export interface DiscordBotStatus {
  connected: boolean;
  linked: boolean;
  applicationId: string | null;
}

/** The raw request of an interaction: signature headers and the unparsed body. */
export interface InteractionRequest {
  signature: string | undefined;
  timestamp: string | undefined;
  rawBody: string;
}

export interface InteractionResult {
  status: 200 | 401 | 404;
  body?: object;
}

export interface DiscordBotService {
  /** Validates the credentials and registers the slash commands; any earlier link is dropped. */
  connect(
    userId: string,
    input: { botToken: string; applicationId: string; publicKey: string },
  ): Promise<DiscordConnectResult>;
  /** Verifies and handles one interaction posted to the user's webhook. */
  handleInteraction(secret: string, request: InteractionRequest): Promise<InteractionResult>;
  /** Confirms the code the bot replied with; throws `LinkCodeError` when it is refused. */
  confirm(userId: string, code: string): Promise<void>;
  status(userId: string): Promise<DiscordBotStatus>;
  /** A channel bound to the decrypted token, built per call; no long-lived client per user. */
  channelFor(userId: string): Promise<ChatChannel | undefined>;
  /** The chat id the user linked, or undefined when no chat is linked. */
  linkedChatId(userId: string): Promise<string | undefined>;
  /** Sends a message, with quick-reply buttons for a question, to the linked chat; false when there is none. */
  deliver(userId: string, message: OutboundMessage, question?: Question): Promise<boolean>;
  /** Adds a handler for updates of linked chats, next to `onLinkedUpdate`. */
  onLinkedUpdate(handler: (userId: string, update: unknown) => Promise<void>): void;
}

const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;
const APPLICATION_ID_PATTERN = /^\d{5,25}$/;
const PUBLIC_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const TOKEN_MAX = 256;
const SIGNATURE_PATTERN = /^[0-9a-fA-F]{128}$/;

/** Response types of an interaction callback and the ephemeral message flag. */
const RESPONSE_PONG = 1;
const RESPONSE_MESSAGE = 4;
const RESPONSE_DEFERRED_UPDATE = 6;
const FLAG_EPHEMERAL = 64;
const OPTION_STRING = 3;
const OPTION_ATTACHMENT = 11;

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyOf(hex: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]),
    format: "der",
    type: "spki",
  });
}

/** Ed25519 over timestamp + body with the application's public key, as Discord signs. */
function signatureValid(publicKeyHex: string, request: InteractionRequest): boolean {
  if (!request.signature || !request.timestamp || !SIGNATURE_PATTERN.test(request.signature)) {
    return false;
  }
  try {
    return verify(
      null,
      Buffer.from(request.timestamp + request.rawBody),
      publicKeyOf(publicKeyHex),
      Buffer.from(request.signature, "hex"),
    );
  } catch {
    return false;
  }
}

const ephemeral = (content: string): InteractionResult => ({
  status: 200,
  body: { type: RESPONSE_MESSAGE, data: { content, flags: FLAG_EPHEMERAL } },
});

export function createDiscordBotService(deps: DiscordBotServiceDeps): DiscordBotService {
  const log = deps.log ?? (() => {});
  const locale = deps.locale ?? "vi";
  const toleranceMs =
    (deps.signatureToleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS) * 1000;
  const say = (key: string, params: Record<string, string> = {}) =>
    renderMessage({ key, params }, locale);

  const builtInCommands = (): DiscordApplicationCommand[] => [
    {
      name: LINK_COMMAND,
      type: 1,
      description: say("notify.discord.command_link"),
    },
    {
      name: CHAT_COMMAND,
      type: 1,
      description: say("notify.discord.command_chat"),
      options: [
        {
          name: CHAT_MESSAGE_OPTION,
          type: OPTION_STRING,
          description: say("notify.discord.option_message"),
          required: true,
        },
      ],
    },
    {
      name: PHOTO_COMMAND,
      type: 1,
      description: say("notify.discord.command_photo"),
      options: [
        {
          name: PHOTO_FILE_OPTION,
          type: OPTION_ATTACHMENT,
          description: say("notify.discord.option_file"),
          required: true,
        },
      ],
    },
  ];

  /** Open photo requests per user; they must outlive the channel instances built per call. */
  const challengesByUser = new Map<string, Map<string, string>>();
  const challengesOf = (userId: string) => {
    let map = challengesByUser.get(userId);
    if (!map) challengesByUser.set(userId, (map = new Map()));
    return map;
  };

  const channelFrom = (record: DiscordBotRecord) =>
    createDiscordChannel({
      baseUrl: deps.discordBaseUrl,
      token: open(deps.secretKey, record.sealedToken, record.userId),
      applicationId: record.applicationId,
      clock: deps.clock,
      builtInCommands: builtInCommands(),
      challenges: challengesOf(record.userId),
    });

  const linkedHandlers: Array<(userId: string, update: unknown) => Promise<void>> = [];
  const forwardLinked = async (userId: string, update: unknown) => {
    await deps.onLinkedUpdate?.(userId, update);
    for (const handler of linkedHandlers) await handler(userId, update);
  };

  return {
    async linkedChatId(userId) {
      return (await deps.links.findByUser(userId, "discord"))?.externalId;
    },
    async deliver(userId, message, question) {
      const record = await deps.store.findByUser(userId);
      const target = await this.linkedChatId(userId);
      if (!record || target === undefined) return false;
      const channel = channelFrom(record);
      await (question
        ? channel.sendQuestion(target, message, question)
        : channel.send(target, message));
      return true;
    },
    onLinkedUpdate(handler) {
      linkedHandlers.push(handler);
    },
    async connect(userId, input) {
      const { botToken, applicationId, publicKey } = input;
      if (
        typeof botToken !== "string" ||
        botToken === "" ||
        botToken.length > TOKEN_MAX ||
        !APPLICATION_ID_PATTERN.test(applicationId) ||
        !PUBLIC_KEY_PATTERN.test(publicKey)
      ) {
        throw new InvalidBotCredentialError("invalid bot credentials");
      }
      try {
        // The key must be the application's own: with a key of their own, a user could forge
        // `/link` for any channel and read the code in the reply.
        const me = await fetchWithPolicy(
          `${deps.discordBaseUrl}/api/v10/applications/@me`,
          { headers: { authorization: `Bot ${botToken}` } },
          { idempotent: true },
        );
        const application = me.ok
          ? ((await me.json()) as { id?: unknown; verify_key?: unknown })
          : undefined;
        if (
          String(application?.id) !== applicationId ||
          String(application?.verify_key).toLowerCase() !== publicKey.toLowerCase()
        ) {
          throw new InvalidBotCredentialError("bot token or public key does not match");
        }
        const channel = createDiscordChannel({
          baseUrl: deps.discordBaseUrl,
          token: botToken,
          applicationId,
          clock: deps.clock,
          builtInCommands: builtInCommands(),
        });
        await channel.registerMenu("", []);

        const secret = randomBytes(32).toString("base64url");
        await deps.links.remove(userId, "discord");
        await deps.store.save({
          userId,
          applicationId,
          publicKey: publicKey.toLowerCase(),
          sealedToken: seal(deps.secretKey, botToken, userId),
          secretIndex: blindIndex(deps.secretKey, secret),
          ...NO_PENDING_CODE,
          createdAt: deps.clock.now().toISOString(),
        });
        log(`discord bot connected for user ${userId}; waiting for the link command`);
        return {
          interactionsUrl: `${deps.publicBaseUrl}/webhooks/discord/${secret}`,
          applicationId,
        };
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) throw err;
        throw new InvalidBotCredentialError("discord rejected the bot credentials");
      }
    },

    async handleInteraction(secret, request) {
      const record = await deps.store.findBySecretIndex(blindIndex(deps.secretKey, secret));
      if (!record) return { status: 404 };
      if (!signatureValid(record.publicKey, request)) return { status: 401 };
      // A signed but old request is a replay.
      const sentAt = Number(request.timestamp) * 1000;
      if (!Number.isFinite(sentAt) || Math.abs(deps.clock.now().getTime() - sentAt) > toleranceMs) {
        return { status: 401 };
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let interaction: any;
      try {
        interaction = JSON.parse(request.rawBody);
      } catch {
        return { status: 401 };
      }
      if (interaction?.type === INTERACTION_PING) {
        return { status: 200, body: { type: RESPONSE_PONG } };
      }

      if (
        interaction?.type === INTERACTION_COMMAND &&
        interaction.data?.name === LINK_COMMAND &&
        interaction.channel_id !== undefined
      ) {
        const { code, pending } = newLinkCode(
          deps.secretKey,
          record.userId,
          String(interaction.channel_id),
          deps.clock.now(),
          deps.linkCodeTtlMinutes,
        );
        await deps.store.setCode(record.userId, pending);
        log(`discord link code sent for user ${record.userId}`);
        return ephemeral(say("notify.discord.link_code", { code }));
      }

      if (!(await deps.links.findByUser(record.userId, "discord"))) {
        return ephemeral(say("notify.discord.not_linked"));
      }
      await forwardLinked(record.userId, interaction);
      return interaction?.type === INTERACTION_COMPONENT
        ? { status: 200, body: { type: RESPONSE_DEFERRED_UPDATE } }
        : ephemeral(say("notify.discord.received"));
    },

    async confirm(userId, code) {
      const record = await deps.store.findByUser(userId);
      const externalId = await confirmLinkCode({
        channel: "discord",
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
      log(`discord channel linked for user ${userId}`);
      try {
        await channelFrom(record!).send(externalId, {
          id: `channel-linked-${userId}`,
          class: "timed",
          message: { key: "notify.channel_linked", params: {} },
          locale,
          sourceService: "notify",
          isWakeUp: false,
          createdAt: deps.clock.now().toISOString(),
        });
      } catch {
        log(`discord confirmation message failed for user ${userId}`);
      }
    },

    async status(userId) {
      const record = await deps.store.findByUser(userId);
      return {
        connected: record !== undefined,
        linked: (await deps.links.findByUser(userId, "discord")) !== undefined,
        applicationId: record?.applicationId ?? null,
      };
    },

    async channelFor(userId) {
      const record = await deps.store.findByUser(userId);
      return record ? channelFrom(record) : undefined;
    },
  };
}
