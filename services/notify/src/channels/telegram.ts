import { fetchWithPolicy } from "@my-wife/service-kit";
import type { InboundReply, Question, SendResult } from "@my-wife/contracts";
import type { MenuChannel } from "../commands/menu";
import { renderMessage } from "../i18n";
import { readPhoto } from "./photo-download";
import { telegramSentAt } from "./channel-time";

export interface TelegramChannelOptions {
  /** Bot API origin; the emulated server in tests, `https://api.telegram.org` otherwise. */
  baseUrl: string;
  token: string;
  clock: { now(): Date };
  /**
   * Open photo requests (chat id to challenge id). The caller keeps it across channel instances,
   * since a channel is built per call; defaults to a map private to this instance.
   */
  challenges?: Map<string, string>;
}

/** Loosely typed Telegram JSON; every field is validated before use. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TelegramJson = any;

/** One Bot API call. Errors never carry the URL, so the token cannot leak through them. */
export async function callTelegramApi(
  baseUrl: string,
  token: string,
  method: string,
  body: unknown,
): Promise<TelegramJson> {
  let res: Response;
  try {
    res = await fetchWithPolicy(`${baseUrl}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(`telegram ${method} failed: network error`);
  }
  if (!res.ok) throw new Error(`telegram ${method} failed with HTTP ${res.status}`);
  return res.json();
}

/** Button callback data is `<questionId>:<value>`. */
function parseButton(data: string): { questionId: string; value: string } | null {
  const i = data.indexOf(":");
  return i > 0 ? { questionId: data.slice(0, i), value: data.slice(i + 1) } : null;
}

/** Fields Telegram sets on content that someone else wrote. */
const FORWARD_FIELDS = [
  "forward_origin",
  "forward_from",
  "forward_from_chat",
  "forward_sender_name",
  "forward_date",
  "via_bot",
];

/** Whether the message of an update was forwarded or sent through another bot. */
export function isForwardedMessage(raw: TelegramJson): boolean {
  return FORWARD_FIELDS.some((field) => raw?.message?.[field] !== undefined);
}

/** Telegram implementation of the shared `ChatChannel` interface. `raw` updates are untrusted. */
export function createTelegramChannel(opts: TelegramChannelOptions): MenuChannel {
  const challenges = opts.challenges ?? new Map<string, string>();

  const api = (method: string, body: unknown): Promise<TelegramJson> =>
    callTelegramApi(opts.baseUrl, opts.token, method, body);

  const sendText = async (
    target: string,
    text: string,
    buttons: Array<{ text: string; callback_data: string }> = [],
  ): Promise<SendResult> => {
    const out = await api("sendMessage", {
      chat_id: Number(target),
      text,
      reply_markup: { inline_keyboard: buttons.length ? [buttons] : [] },
    });
    return {
      externalMessageId: String(out.result.message_id),
      acceptedAt: opts.clock.now().toISOString(),
    };
  };

  const buttonsFor = (question: Question, locale: "vi" | "en") =>
    question.options.map((o) => ({
      text: renderMessage({ key: o.labelKey, params: {} }, locale),
      callback_data: `${question.id}:${o.value}`,
    }));

  return {
    kind: "telegram",
    async registerMenu(target, entries) {
      await api("setMyCommands", {
        commands: entries,
        scope: { type: "chat", chat_id: Number(target) },
      });
    },
    send: (target, m) => sendText(target, renderMessage(m.message, m.locale)),
    sendQuestion: (target, m, question) =>
      sendText(target, renderMessage(m.message, m.locale), buttonsFor(question, m.locale)),
    async sendPhotoRequest(target, m, challengeId) {
      const result = await sendText(target, renderMessage(m.message, m.locale));
      challenges.set(target, challengeId);
      return result;
    },
    async parseReply(raw: TelegramJson): Promise<InboundReply | null> {
      const receivedAt = opts.clock.now();
      const sentAt = receivedAt.toISOString();
      const cb = raw?.callback_query;
      if (cb && typeof cb.data === "string") {
        const b = parseButton(cb.data);
        return b ? { kind: "button", ...b, externalId: String(cb.from.id), sentAt } : null;
      }
      const msg = raw?.message;
      if (!msg?.chat) return null;
      const externalId = String(msg.chat.id);
      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        return {
          kind: "photo",
          challengeId: challenges.get(externalId) ?? null,
          fileRef: msg.photo.at(-1).file_id,
          externalId,
          // The hard fact of a photo check-in: a late delivery must not count against the user.
          sentAt: telegramSentAt(msg.date, receivedAt),
        };
      }
      if (typeof msg.text === "string") return { kind: "text", text: msg.text, externalId, sentAt };
      return null;
    },
    async receivePhoto(reply) {
      const file = await api("getFile", { file_id: reply.fileRef });
      const res = await fetchWithPolicy(
        `${opts.baseUrl}/file/bot${opts.token}/${file.result.file_path}`,
        {},
        { idempotent: true },
      );
      if (!res.ok) throw new Error(`telegram file download failed with HTTP ${res.status}`);
      return readPhoto(res);
    },
    /** `userToken` is the six-digit code shown on the screen; the user sends it to their bot. */
    async link(userToken, raw: TelegramJson) {
      const text = raw?.message?.text;
      if (
        typeof text !== "string" ||
        text.trim() !== userToken ||
        raw.message.chat?.type !== "private"
      )
        throw new Error("link code does not match");
      return { externalId: String(raw.message.chat.id) };
    },
    async health() {
      try {
        await api("getMe", {});
        return { healthy: true };
      } catch (err) {
        return { healthy: false, detail: String(err) };
      }
    },
  };
}
