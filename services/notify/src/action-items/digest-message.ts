import type { ActionItem, Locale, OutboundMessage } from "@my-wife/contracts";
import { renderMessage } from "../i18n";

/** The one message that lists open action items; its text comes from `notify.todo_digest`. */
export function buildTodoDigestMessage(
  userId: string,
  items: ActionItem[],
  locale: Locale,
  now: Date,
): OutboundMessage {
  return {
    id: `todo-digest-${userId}-${now.toISOString()}`,
    class: "digest",
    message: { key: "notify.todo_digest", params: { count: items.length } },
    locale,
    sourceService: "notify",
    isWakeUp: false,
    createdAt: now.toISOString(),
  };
}

export function renderTodoDigest(message: OutboundMessage): string {
  return renderMessage(message.message, message.locale);
}
