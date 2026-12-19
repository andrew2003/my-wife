import {
  AnswerQuestionResponseSchema,
  ChatMessageResponseSchema,
  CommandSuggestResponseSchema,
  InboxItemSchema,
  InboxResponseSchema,
  type CommandSuggestion,
  type MessageTopic,
  type QuestionState,
  type Sticker,
} from "@my-wife/contracts";
import type { z } from "zod";
import {
  expressionArtKey,
  resolveExpression,
  type ExpressionKey,
  type ExpressionSettings,
  type ExpressionState,
} from "./expressions";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type InboxItem = z.infer<typeof InboxItemSchema>;

export type AnswerResult = { status: "answered"; accepted: boolean } | { status: "error" };

const OPEN_STATES: readonly QuestionState[] = ["created", "delivered", "delivered_inbox_only"];

/** Buttons are usable only for an open question that has not expired. */
export function canAnswer(item: InboxItem, now: Date): boolean {
  const q = item.question;
  if (q === null || !OPEN_STATES.includes(q.state)) return false;
  return new Date(q.expiresAt).getTime() > now.getTime();
}

/**
 * The expression state of a message, decided in code from its class and
 * question state; the user's mapping then picks the sticker from the active set.
 */
export function inboxExpressionState(item: InboxItem, now: Date): ExpressionState {
  if (item.question?.state === "answered") return "task_done";
  if (canAnswer(item, now)) return "needs_answer";
  switch (item.class) {
    case "urgent":
      return "fault_penalty";
    case "timed":
      return "greeting";
    default:
      return "news";
  }
}

/** Art key of the sticker shown on one of her messages. */
export function inboxStickerKey(item: InboxItem, now: Date, settings: ExpressionSettings): string {
  return resolveExpression(settings, inboxExpressionState(item, now));
}

/** The five filters of the Messages heading; `all` sends no filter. */
export const INBOX_FILTERS = ["all", "task", "money", "routine", "ask"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

/** Items per page; older pages come on scroll. */
export const INBOX_PAGE_SIZE = 50;

/** The four stickers of a set, in the order of the picker. */
export const STICKERS: readonly Sticker[] = ["bear_hug", "cheer", "puzzled", "sleepy"];

/** The expression of the active set that draws each sticker. */
const STICKER_EXPRESSION: Readonly<Record<Sticker, ExpressionKey>> = {
  bear_hug: "love",
  cheer: "joy",
  puzzled: "ask",
  sleepy: "sleep",
};

/** Art key of a sticker in the active expression set (the sticker button uses the bear hug). */
export function stickerArtKey(settings: ExpressionSettings, sticker: Sticker): string {
  return expressionArtKey(settings.set, STICKER_EXPRESSION[sticker]);
}

/** A question the user can still answer; the service decides when one expires (ADR 0118). */
export function isOpenQuestion(item: InboxItem): boolean {
  return item.question !== null && OPEN_STATES.includes(item.question.state);
}

/**
 * The expression state of a bot message, decided in code (Q-BS): an open question asks for an
 * answer, urgent and timed messages greet, a digest is news, a reply or an answered question is done.
 */
export function messageExpressionState(item: InboxItem): ExpressionState {
  if (isOpenQuestion(item)) return "needs_answer";
  if (item.question?.state === "answered" || item.class === "reply") return "task_done";
  if (item.class === "urgent" || item.class === "timed") return "greeting";
  return "news";
}

export function messageExpressionKey(item: InboxItem, settings: ExpressionSettings): string {
  return resolveExpression(settings, messageExpressionState(item));
}

/** The reply notify records after a quick reply is drawn green, as on the artboard. */
export const ANSWER_CONFIRMED_KEY = "notify.thread.answer_confirmed";

/** Day of an instant in the user's time zone, `YYYY-MM-DD`. */
export function localDay(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

/** Time of an instant in the user's time zone, `HH:MM`. */
export function localTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(new Date(iso));
}

/**
 * Oldest first, as a conversation reads. The service returns the newest first, so the list is
 * reversed before a stable sort: items with the same instant keep the order the service gave.
 */
export function chronological(items: readonly InboxItem[]): InboxItem[] {
  return [...items].reverse().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Option value to the literal label of every question in the thread. */
export function optionLabels(items: readonly InboxItem[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const item of items) {
    for (const option of item.question?.options ?? [])
      labels.set(option.value, option.label ?? option.labelKey);
  }
  return labels;
}

/** One value of a filter as the query of `GET /api/notify/inbox`. */
export function filterQuery(filter: InboxFilter): Record<string, string> {
  if (filter === "all") return {};
  if (filter === "ask") return { awaitingAnswer: "true" };
  return { topic: filter satisfies MessageTopic };
}

export interface InboxPage {
  items: InboxItem[];
  nextCursor: string | null;
}
export type InboxPageResult = ({ status: "ready" } & InboxPage) | { status: "error" };

/** Reads one page of the thread through the gateway, newest first. */
export async function loadInboxPage(
  filter: InboxFilter,
  cursor: string | null = null,
  doFetch: FetchLike = fetch,
): Promise<InboxPageResult> {
  const params = new URLSearchParams({ limit: String(INBOX_PAGE_SIZE), ...filterQuery(filter) });
  if (cursor) params.set("cursor", cursor);
  try {
    const res = await doFetch(`/api/notify/inbox?${params.toString()}`, { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const parsed = InboxResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    return { status: "ready", ...parsed.data.data };
  } catch {
    return { status: "error" };
  }
}

/** Replies to a question from the web; the first reply from any channel wins. */
export async function answerInboxQuestion(
  questionId: string,
  value: string,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  try {
    const res = await doFetch("/api/notify/questions/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ questionId, value }),
    });
    if (!res.ok) return { status: "error" };
    const parsed = AnswerQuestionResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    return { status: "answered", accepted: parsed.data.data.accepted };
  } catch {
    return { status: "error" };
  }
}

/** What the user sends: free text or a command, or a sticker. */
export type OutgoingMessage = { text: string } | { sticker: Sticker };

/** Sends a message or a sticker to the bot; the bot's reply is read back from the thread. */
export async function sendChatMessage(
  message: OutgoingMessage,
  doFetch: FetchLike = fetch,
): Promise<{ ok: boolean }> {
  try {
    const res = await doFetch("/api/chat/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (!res.ok) return { ok: false };
    const parsed = ChatMessageResponseSchema.safeParse(await res.json());
    return { ok: parsed.success && parsed.data.ok };
  } catch {
    return { ok: false };
  }
}

/** Autocomplete only for `/` plus letters and no space, as the service does. */
export function isCommandDraft(draft: string): boolean {
  return /^\/[a-z0-9_]*$/i.test(draft);
}

export type SuggestResult = { status: "ready"; items: CommandSuggestion[] } | { status: "error" };

/** Reads the commands that match a draft such as `/ta`, in the order the service returns them. */
export async function loadCommandSuggestions(
  draft: string,
  locale: string,
  doFetch: FetchLike = fetch,
): Promise<SuggestResult> {
  try {
    const params = new URLSearchParams({ q: draft, locale });
    const res = await doFetch(`/api/notify/commands/suggest?${params.toString()}`, {
      cache: "no-store",
    });
    if (!res.ok) return { status: "error" };
    const parsed = CommandSuggestResponseSchema.safeParse(await res.json());
    return parsed.success
      ? { status: "ready", items: parsed.data.data.items }
      : { status: "error" };
  } catch {
    return { status: "error" };
  }
}
