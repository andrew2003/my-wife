/** Delivery of an urgent message another service hands over (spec 21 section 3, spec 31). */
import type { Locale, OutboundMessage } from "@my-wife/contracts";
import { ChatDeliveryError } from "../action-items/chat-health";
import type { Inbox } from "../dispatch/dispatcher";
import { renderMessage } from "../i18n";
import type { PushService } from "../push/push-service";

/** `web`: the prompt on the web; `chat`: the message in the linked chat after the chat delay. */
export const URGENT_STAGES = ["web", "chat"] as const;
export type UrgentStage = (typeof URGENT_STAGES)[number];

/** How many chat sends are remembered, so that a repeated request sends nothing; technical. */
const SENT_MAX = 1000;

export function createUrgentDelivery(deps: {
  inbox: Inbox;
  push?: PushService | undefined;
  locale: (userId: string) => Promise<Locale>;
  /** True when a linked chat took the message. */
  chat: (userId: string, message: OutboundMessage) => Promise<boolean>;
  onChatRefused: (userId: string) => Promise<void> | undefined;
  log: { warn(obj: object, msg: string): void };
}) {
  const running = new Map<string, Promise<boolean>>();
  const sent = new Set<string>();

  async function deliver(userId: string, message: OutboundMessage, stage: UrgentStage) {
    const localized = { ...message, locale: await deps.locale(userId) };
    let entry = (await deps.inbox.list(userId)).find((e) => e.message.id === message.id);
    if (!entry) {
      entry = {
        message: localized,
        pendingDigest: false,
        // Listed as text: the web has no catalogue for these keys.
        thread: {
          author: "bot",
          text: renderMessage(localized.message, localized.locale),
          origin: null,
        },
      };
      await deps.inbox.add(userId, entry);
      // Not awaited: a slow push service never holds the message back.
      void deps.push
        ?.send(userId, localized)
        .catch((err: unknown) => deps.log.warn({ err }, "urgent message was not pushed"));
    }
    // The web stage is delivered once the app lists the message.
    if (stage === "web") return true;
    const key = `${userId}:${message.id}`;
    if (entry.delivery || sent.has(key)) return true;
    try {
      if (!(await deps.chat(userId, localized))) return false;
    } catch (err) {
      deps.log.warn({ err }, "urgent message was not delivered to the chat");
      if (err instanceof ChatDeliveryError) await deps.onChatRefused(userId);
      return false;
    }
    if (sent.size >= SENT_MAX) sent.delete(sent.values().next().value!);
    sent.add(key);
    return true;
  }

  /** Whether the stage reached the user. A request still running is joined, not repeated. */
  return (userId: string, message: OutboundMessage, stage: UrgentStage): Promise<boolean> => {
    const key = `${userId}:${message.id}:${stage}`;
    let run = running.get(key);
    if (!run) {
      run = deliver(userId, message, stage).finally(() => running.delete(key));
      running.set(key, run);
    }
    return run;
  };
}
