/**
 * The `channel_unhealthy` item of the chat bot (ADR 0146). Delivery retries are kept in memory,
 * so the stored action item is the record that the chat fails.
 */
import type { ActionItem, ActionItemReport } from "@my-wife/contracts";
import type { ActionItemService } from "./action-item-service";

const CHAT_BOT_ITEM: ActionItemReport = {
  kind: "channel_unhealthy",
  ownerService: "notify",
  ref: "chat_bot",
  title: { key: "notify.action.chat_bot_failed", params: {} },
  dueAt: null,
  link: "/settings?section=channels",
};

const isChatBot = (item: ActionItem) =>
  item.kind === CHAT_BOT_ITEM.kind && item.ref === CHAT_BOT_ITEM.ref;

/** A message the linked chat refused; a user without a linked chat never causes it. */
export class ChatDeliveryError extends Error {
  constructor(cause: unknown) {
    super("the chat did not take the message", { cause });
    this.name = "ChatDeliveryError";
  }
}

/** Neither call throws: the health record must not change what happens to the message. */
export function createChatHealth(deps: {
  actionItems: Pick<ActionItemService, "sync">;
  log: (err: unknown) => void;
}) {
  const set = (userId: string, items: ActionItemReport[]) =>
    deps.actionItems.sync(userId, "notify", items, isChatBot).then(() => {}, deps.log);
  return {
    failed: (userId: string) => set(userId, [CHAT_BOT_ITEM]),
    restored: (userId: string) => set(userId, []),
  };
}
