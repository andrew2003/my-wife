import {
  createHash,
  createPublicKey,
  randomBytes,
  randomInt,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { notifyEvents, type ChatChannel, type Locale } from "@my-wife/contracts";
import { fetchWithPolicy } from "@my-wife/service-kit";
import { renderMessage } from "../i18n";
import { blindIndex, open, seal } from "../push/secret-box";
import type { ChannelLinkStore, PublishedEvent } from "./channel-service";
import {
  INTERACTION_COMMAND,
  INTERACTION_COMPONENT,
  INTERACTION_PING,
  LINK_CODE_OPTION,
  LINK_COMMAND,
  PHOTO_COMMAND,
  PHOTO_FILE_OPTION,
  commandOptions,
  createDiscordChannel,
  type DiscordApplicationCommand,
} from "./discord";
import { InvalidBotCredentialError } from "./telegram-bots";

export { InvalidBotCredentialError };

/** Stored record of one user's Discord bot. The token and the webhook secret are never kept in clear. */
export interface DiscordBotRecord {
  userId: string;
  applicationId: string;
  /** Ed25519 public key (hex) of the application; public, used to verify interactions. */
  publicKey: string;
  /** AES-256-GCM sealed bot token. */
  sealedToken: string;
  /** Keyed hash of the secret path segment of the interactions URL. */
  secretIndex: string;
  /** Hash of the pending six-digit code; null once used. */
  codeHash: string | null;
  codeExpiresAt: string | null;
  createdAt: string;
}

export interface DiscordBotStore {
  save(record: DiscordBotRecord): void;
  findByUser(userId: string): DiscordBotRecord | undefined;
  findBySecretIndex(index: string): DiscordBotRecord | undefined;
}

export class InMemoryDiscordBotStore implements DiscordBotStore {
  private records = new Map<string, DiscordBotRecord>();
  save(record: DiscordBotRecord) {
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
  /** How far a signed timestamp may be from now before the request is refused. Default 5 minutes. */
  signatureToleranceSeconds?: number;
}

export interface DiscordConnectResult {
  /** Paste this as the "Interactions Endpoint URL" of the application. */
  interactionsUrl: string;
  code: string;
  expiresAt: string;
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
  /** Validates the credentials, registers the slash commands and starts a link code. */
  connect(
    userId: string,
    input: { botToken: string; applicationId: string; publicKey: string },
  ): Promise<DiscordConnectResult>;
  /** Verifies and handles one interaction posted to the user's webhook. */
  handleInteraction(secret: string, request: InteractionRequest): Promise<InteractionResult>;
  status(userId: string): DiscordBotStatus;
  /** A channel bound to the decrypted token, built per call; no long-lived client per user. */
  channelFor(userId: string): Promise<ChatChannel | undefined>;
}

const DEFAULT_CODE_TTL_MINUTES = 15;
const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;
const CODE_PATTERN = /^\d{6}$/;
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

const hash = (value: string) => createHash("sha256").update(value).digest();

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
  const ttlMs = (deps.linkCodeTtlMinutes ?? DEFAULT_CODE_TTL_MINUTES) * 60_000;
  const toleranceMs =
    (deps.signatureToleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS) * 1000;
  const say = (key: string) => renderMessage({ key, params: {} }, locale);

  const builtInCommands = (): DiscordApplicationCommand[] => [
    {
      name: LINK_COMMAND,
      type: 1,
      description: say("notify.discord.command_link"),
      options: [
        {
          name: LINK_CODE_OPTION,
          type: OPTION_STRING,
          description: say("notify.discord.option_code"),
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

  const codeMatches = (record: DiscordBotRecord, code: string): boolean => {
    if (!record.codeHash || !record.codeExpiresAt || !CODE_PATTERN.test(code)) return false;
    if (deps.clock.now().getTime() >= Date.parse(record.codeExpiresAt)) return false;
    return timingSafeEqual(hash(code), Buffer.from(record.codeHash, "hex"));
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const linkCodeOf = (interaction: any): string | undefined => {
    if (interaction?.type !== INTERACTION_COMMAND || interaction.data?.name !== LINK_COMMAND) {
      return undefined;
    }
    const value = commandOptions(interaction).find((o) => o.name === LINK_CODE_OPTION)?.value;
    return typeof value === "string" ? value.trim() : undefined;
  };

  return {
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
        // The bot user of an application has the application's id: that ties token and id together.
        const me = await fetchWithPolicy(
          `${deps.discordBaseUrl}/api/v10/users/@me`,
          { headers: { authorization: `Bot ${botToken}` } },
          { idempotent: true },
        );
        if (!me.ok || String(((await me.json()) as { id?: unknown })?.id) !== applicationId) {
          throw new InvalidBotCredentialError("bot token does not match the application");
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
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        const expiresAt = new Date(deps.clock.now().getTime() + ttlMs).toISOString();
        deps.store.save({
          userId,
          applicationId,
          publicKey: publicKey.toLowerCase(),
          sealedToken: seal(deps.secretKey, botToken, userId),
          secretIndex: blindIndex(deps.secretKey, secret),
          codeHash: hash(code).toString("hex"),
          codeExpiresAt: expiresAt,
          createdAt: deps.clock.now().toISOString(),
        });
        log(`discord bot connected for user ${userId}; waiting for the link code`);
        return {
          interactionsUrl: `${deps.publicBaseUrl}/webhooks/discord/${secret}`,
          code,
          expiresAt,
        };
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) throw err;
        throw new InvalidBotCredentialError("discord rejected the bot credentials");
      }
    },

    async handleInteraction(secret, request) {
      const record = deps.store.findBySecretIndex(blindIndex(deps.secretKey, secret));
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

      const code = linkCodeOf(interaction);
      if (code !== undefined) {
        if (!codeMatches(record, code)) return ephemeral(say("notify.discord.link_invalid"));
        const channel = channelFrom(record);
        const { externalId } = await channel.link(code, interaction);
        deps.store.save({ ...record, codeHash: null, codeExpiresAt: null });
        deps.links.add({ userId: record.userId, channel: "discord", externalId });
        await deps.publish({
          name: "channel.linked",
          payload: notifyEvents["channel.linked"].parse({ channel: "discord" }),
          context: { channel: "discord", externalId, userId: record.userId },
        });
        log(`discord channel linked for user ${record.userId}`);
        return ephemeral(say("notify.channel_linked"));
      }

      if (!deps.links.findByUser(record.userId, "discord")) {
        return ephemeral(say("notify.discord.not_linked"));
      }
      await deps.onLinkedUpdate?.(record.userId, interaction);
      return interaction?.type === INTERACTION_COMPONENT
        ? { status: 200, body: { type: RESPONSE_DEFERRED_UPDATE } }
        : ephemeral(say("notify.discord.received"));
    },

    status(userId) {
      const record = deps.store.findByUser(userId);
      return {
        connected: record !== undefined,
        linked: deps.links.findByUser(userId, "discord") !== undefined,
        applicationId: record?.applicationId ?? null,
      };
    },

    async channelFor(userId) {
      const record = deps.store.findByUser(userId);
      return record ? channelFrom(record) : undefined;
    },
  };
}
