import { fetchWithPolicy } from "@my-wife/service-kit";
import type { InboundReply, Question, SendResult } from "@my-wife/contracts";
import type { MenuChannel } from "../commands/menu";
import { renderMessage } from "../i18n";
import { discordSentAt } from "./channel-time";
import { readPhoto } from "./photo-download";

export interface DiscordChannelOptions {
  /** Discord origin; the emulated server in tests, `https://discord.com` otherwise. */
  baseUrl: string;
  token: string;
  /** Application id the slash commands are registered under; menus are skipped without it. */
  applicationId?: string;
  clock: { now(): Date };
  /**
   * Commands every menu registration keeps (the link and photo commands), because Discord replaces
   * the whole list of an application on each registration.
   */
  builtInCommands?: DiscordApplicationCommand[];
  /**
   * Open photo requests (Discord channel id to challenge id). The caller keeps it across channel
   * instances, since a channel is built per call; defaults to a map private to this instance.
   */
  challenges?: Map<string, string>;
}

/** A slash command as the Discord API takes it. */
export interface DiscordApplicationCommand {
  name: string;
  type: 1;
  description: string;
  options?: Array<{ name: string; type: number; description: string; required: boolean }>;
}

/** Discord limits a slash command description to 100 characters. */
const DISCORD_DESCRIPTION_MAX = 100;

/** Hosts besides `baseUrl` that may serve attachments. */
const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** Loosely typed interaction JSON; every field is validated before use. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DiscordJson = any;

/** Interaction types of the Discord interactions webhook. */
export const INTERACTION_PING = 1;
export const INTERACTION_COMMAND = 2;
export const INTERACTION_COMPONENT = 3;
/** Slash command option type of an attachment. */
const OPTION_ATTACHMENT = 11;

/** The slash command that links a channel, and its option holding the six-digit code. */
export const LINK_COMMAND = "link";
export const LINK_CODE_OPTION = "code";
/** The slash command that carries a photo as an attachment option, and that option. */
export const PHOTO_COMMAND = "photo";
export const PHOTO_FILE_OPTION = "file";
/**
 * The slash command that carries free text to the chat, and its option. Interactions never show
 * the bot an ordinary message (ADR 0022).
 */
export const CHAT_COMMAND = "chat";
export const CHAT_MESSAGE_OPTION = "message";

interface CommandOption {
  name: string;
  type: number;
  value: unknown;
}

export const commandOptions = (raw: DiscordJson): CommandOption[] =>
  Array.isArray(raw?.data?.options) ? raw.data.options : [];

/** The Discord user behind an interaction: `member.user` in a server, `user` in a direct message. */
export const interactionUserId = (raw: DiscordJson): string | undefined => {
  const id = raw?.member?.user?.id ?? raw?.user?.id;
  return id === undefined ? undefined : String(id);
};

/** The URL of the first attachment option of a slash command, from the resolved data. */
function commandAttachmentUrl(raw: DiscordJson): string | undefined {
  const option = commandOptions(raw).find((o) => o.type === OPTION_ATTACHMENT);
  const url = option ? raw.data?.resolved?.attachments?.[String(option.value)]?.url : undefined;
  return typeof url === "string" ? url : undefined;
}

/** A structured command as text: `/name value value`. Only option values the user typed. */
function commandText(raw: DiscordJson): string {
  const values = commandOptions(raw)
    .filter((o) => typeof o.value === "string" || typeof o.value === "number")
    .map((o) => String(o.value));
  return ["/" + String(raw.data.name), ...values].join(" ");
}

/** Channel type of a direct message between two; a group DM is 3. */
const CHANNEL_DM = 1;
/** Interaction context of the DM with the app's own bot; other DMs and group DMs are 2. */
const CONTEXT_BOT_DM = 1;

/**
 * Whether an interaction was made in the direct message with the bot, where nobody else can
 * write. A group DM has no `guild_id` either, so the channel type is asked; unknown is no.
 */
export function isBotDirectMessage(raw: DiscordJson): boolean {
  return (
    raw?.guild_id === undefined &&
    raw?.channel?.type === CHANNEL_DM &&
    (raw.context === undefined || raw.context === CONTEXT_BOT_DM)
  );
}

/** Button custom ids are `<questionId>:<value>`. */
function parseButton(data: string): { questionId: string; value: string } | null {
  const i = data.indexOf(":");
  return i > 0 ? { questionId: data.slice(0, i), value: data.slice(i + 1) } : null;
}

/**
 * Discord implementation of the shared `ChatChannel` interface. `raw` is an interaction payload
 * posted to the user's signed interactions webhook (ADR 0022) and is untrusted. Ordinary messages
 * are never read: replies are slash commands (`/chat` for free text, an attachment option for
 * photos) and button taps. The external id of a chat is the Discord channel id.
 */
export function createDiscordChannel(opts: DiscordChannelOptions): MenuChannel {
  const builtIns = opts.builtInCommands ?? [];
  const challenges = opts.challenges ?? new Map<string, string>();
  const headers = { authorization: `Bot ${opts.token}`, "content-type": "application/json" };

  const api = async (method: string, path: string, body?: unknown): Promise<DiscordJson> => {
    const res = await fetchWithPolicy(`${opts.baseUrl}/api/v10${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`discord ${method} ${path} failed with HTTP ${res.status}`);
    return res.json();
  };

  const sendText = async (
    target: string,
    content: string,
    buttons: Array<{ label: string; customId: string }> = [],
  ): Promise<SendResult> => {
    const out = await api("POST", `/channels/${encodeURIComponent(target)}/messages`, {
      content,
      components: buttons.length
        ? [
            {
              type: 1,
              components: buttons.map((b) => ({
                type: 2,
                style: 1,
                label: b.label,
                custom_id: b.customId,
              })),
            },
          ]
        : [],
    });
    return {
      externalMessageId: String(out.id),
      acceptedAt: opts.clock.now().toISOString(),
    };
  };

  const buttonsFor = (question: Question, locale: "vi" | "en") =>
    question.options.map((o) => ({
      label: renderMessage({ key: o.labelKey, params: {} }, locale),
      customId: `${question.id}:${o.value}`,
    }));

  const attachmentAllowed = (url: string): boolean => {
    try {
      const u = new URL(url);
      return (
        u.origin === new URL(opts.baseUrl).origin ||
        (u.protocol === "https:" && ATTACHMENT_HOSTS.has(u.hostname))
      );
    } catch {
      return false;
    }
  };

  return {
    kind: "discord",
    async registerMenu(_target, entries) {
      if (!opts.applicationId) return;
      // Discord slash commands are registered per application, so the list is bot-wide.
      await api("PUT", `/applications/${encodeURIComponent(opts.applicationId)}/commands`, [
        ...builtIns,
        ...entries
          .filter((e) => !builtIns.some((b) => b.name === e.command))
          .map((e) => ({
            name: e.command,
            type: 1,
            description: e.description.slice(0, DISCORD_DESCRIPTION_MAX),
          })),
      ]);
    },
    send: (target, m) => sendText(target, renderMessage(m.message, m.locale)),
    sendQuestion: (target, m, question) =>
      sendText(target, renderMessage(m.message, m.locale), buttonsFor(question, m.locale)),
    async sendPhotoRequest(target, m, challengeId) {
      const result = await sendText(target, renderMessage(m.message, m.locale));
      challenges.set(target, challengeId);
      return result;
    },
    async parseReply(raw: DiscordJson): Promise<InboundReply | null> {
      const receivedAt = opts.clock.now();
      const sentAt = receivedAt.toISOString();
      if (!raw || raw.channel_id === undefined || !interactionUserId(raw)) return null;
      const externalId = String(raw.channel_id);
      if (raw.type === INTERACTION_COMPONENT) {
        const b = parseButton(String(raw.data?.custom_id ?? ""));
        return b ? { kind: "button", ...b, externalId, sentAt } : null;
      }
      if (raw.type !== INTERACTION_COMMAND || typeof raw.data?.name !== "string") return null;
      if (raw.data.name === LINK_COMMAND) return null;
      const attachmentUrl = commandAttachmentUrl(raw);
      if (attachmentUrl) {
        return {
          kind: "photo",
          challengeId: challenges.get(externalId) ?? null,
          fileRef: attachmentUrl,
          externalId,
          // The hard fact of a photo check-in: a late delivery must not count against the user.
          sentAt: discordSentAt(raw.id, receivedAt),
        };
      }
      const said = commandOptions(raw).find((o) => o.name === CHAT_MESSAGE_OPTION)?.value;
      const text =
        raw.data.name === CHAT_COMMAND && typeof said === "string" ? said : commandText(raw);
      return { kind: "text", text, externalId, sentAt };
    },
    async receivePhoto(reply) {
      // The reference comes from an untrusted update: only fetch from known Discord hosts.
      if (!attachmentAllowed(reply.fileRef)) throw new Error("attachment host is not allowed");
      const res = await fetchWithPolicy(reply.fileRef, { redirect: "error" }, { idempotent: true });
      if (!res.ok) throw new Error(`discord attachment download failed with HTTP ${res.status}`);
      return readPhoto(res);
    },
    async link(userToken, raw: DiscordJson) {
      const code =
        raw?.type === INTERACTION_COMMAND && raw.data?.name === LINK_COMMAND
          ? commandOptions(raw).find((o) => o.name === LINK_CODE_OPTION)?.value
          : undefined;
      if (typeof code !== "string" || code.trim() !== userToken || raw.channel_id === undefined)
        throw new Error("link token does not match");
      return { externalId: String(raw.channel_id) };
    },
    async health() {
      try {
        await api("GET", "/users/@me");
        return { healthy: true };
      } catch (err) {
        return { healthy: false, detail: String(err) };
      }
    },
  };
}
