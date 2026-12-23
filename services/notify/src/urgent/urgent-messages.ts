/**
 * Delivery of an urgent message another service hands over (spec 21 section 3, spec 31). The chat
 * gets at most one per user per minimum gap. A send happens only when the caller asks, since only
 * it knows whether the message is still wanted (answered, expired, pause); a refused one may be
 * asked for again after the backoff. `notify.delivery_failed` announces that the tries ran out, or
 * that a due retry was not asked for. All of this is in memory, like the set of sent messages.
 */
import {
  notifyEvents,
  SETTINGS,
  type ChannelKind,
  type Locale,
  type OutboundMessage,
} from "@my-wife/contracts";
import { ChatDeliveryError } from "../action-items/chat-health";
import { DEFAULT_RETRY_BACKOFF_SECONDS, type Inbox } from "../dispatch/dispatcher";
import { renderMessage } from "../i18n";
import type { PushService } from "../push/push-service";

/** `web`: the prompt on the web; `chat`: the message in the linked chat after the chat delay. */
export const URGENT_STAGES = ["web", "chat"] as const;
export type UrgentStage = (typeof URGENT_STAGES)[number];

/** The user's values; what is absent takes the registry default. */
export interface UrgentSettings {
  deliveryRetries?: number;
  urgentMinGapMinutes?: number;
}

/** How many chat sends and refused messages are remembered; technical. */
const REMEMBERED_MAX = 1000;
/** How long a due retry waits to be asked for; technical, far above the caller's job tick. */
const UNASKED_MS = 60_000;

interface Refused {
  userId: string;
  message: OutboundMessage;
  attempts: number;
  /** Not tried again before this; Infinity once given up. */
  nextAt: number;
  askedAt: number;
}

export function createUrgentDelivery(deps: {
  inbox: Inbox;
  push?: PushService | undefined;
  now: () => Date;
  locale: (userId: string) => Promise<Locale>;
  settings?: ((userId: string) => Promise<UrgentSettings>) | undefined;
  /** True when a linked chat took the message. */
  chat: (userId: string, message: OutboundMessage) => Promise<boolean>;
  /** The linked chat, named in `notify.delivery_failed`. */
  channel: (userId: string) => Promise<ChannelKind | undefined>;
  onChatRefused: (userId: string) => Promise<void> | undefined;
  publishFailed: (userId: string, payload: unknown) => Promise<void> | undefined;
  log: { warn(obj: object, msg: string): void };
}) {
  const running = new Map<string, Promise<boolean>>();
  const sent = new Set<string>();
  const refused = new Map<string, Refused>();
  /** When the last urgent message of each user went to the chat. */
  const lastChatAt = new Map<string, number>();
  /** One chat send per user at a time, so that two messages cannot both pass the gap. */
  const queues = new Map<string, Promise<unknown>>();

  /** Settings that cannot be read never hold an urgent message back: the defaults apply. */
  async function settingsOf(userId: string): Promise<UrgentSettings> {
    try {
      return (await deps.settings?.(userId)) ?? {};
    } catch (err) {
      deps.log.warn({ err }, "urgent message settings not read; using the defaults");
      return {};
    }
  }

  /** Whether the gap still holds another message of this user back. */
  function withinGap(userId: string, settings: UrgentSettings): boolean {
    const last = lastChatAt.get(userId);
    if (last === undefined) return false;
    // Never longer than the default, as in monitor (ADR 0147).
    const fallback = SETTINGS["monitor.urgent_min_gap_minutes"].default;
    const minutes = Math.min(settings.urgentMinGapMinutes ?? fallback, fallback);
    return deps.now().getTime() - last < minutes * 60_000;
  }

  async function onRefusal(userId: string, message: OutboundMessage, settings: UrgentSettings) {
    const key = `${userId}:${message.id}`;
    const attempts = (refused.get(key)?.attempts ?? 0) + 1;
    const maxRetries = settings.deliveryRetries ?? SETTINGS["notify.delivery_retries"].default;
    const backoff = DEFAULT_RETRY_BACKOFF_SECONDS;
    const left = attempts <= maxRetries;
    const nextAt = left
      ? deps.now().getTime() + backoff[Math.min(attempts, backoff.length) - 1]! * 1000
      : Infinity;
    if (!refused.has(key) && refused.size >= REMEMBERED_MAX) {
      refused.delete(refused.keys().next().value!);
    }
    refused.set(key, { userId, message, attempts, nextAt, askedAt: deps.now().getTime() });
    if (!left) await announceFailure(userId, message.id, attempts);
  }

  async function announceFailure(userId: string, messageId: string, attempts: number) {
    try {
      const channel = (await deps.channel(userId)) ?? SETTINGS["notify.channel"].default;
      await deps.publishFailed(
        userId,
        notifyEvents["notify.delivery_failed"].parse({ messageId, channel, attempts }),
      );
    } catch (err) {
      deps.log.warn({ err }, "could not announce a failed urgent message");
    }
  }

  async function attempt(userId: string, message: OutboundMessage): Promise<boolean> {
    const key = `${userId}:${message.id}`;
    if (sent.has(key)) return true;
    const pending = refused.get(key);
    if (pending && deps.now().getTime() < pending.nextAt) return false;
    const settings = await settingsOf(userId);
    if (withinGap(userId, settings)) return false;
    const startedAt = deps.now().getTime();
    try {
      if (!(await deps.chat(userId, message))) {
        // No linked chat: nothing to retry until the caller asks again.
        refused.delete(key);
        return false;
      }
    } catch (err) {
      deps.log.warn({ err }, "urgent message was not delivered to the chat");
      if (err instanceof ChatDeliveryError) await deps.onChatRefused(userId);
      await onRefusal(userId, message, settings);
      return false;
    }
    refused.delete(key);
    lastChatAt.set(userId, startedAt);
    if (sent.size >= REMEMBERED_MAX) sent.delete(sent.values().next().value!);
    sent.add(key);
    return true;
  }

  function sendToChat(userId: string, message: OutboundMessage): Promise<boolean> {
    const pending = refused.get(`${userId}:${message.id}`);
    if (pending) pending.askedAt = deps.now().getTime();
    const run = (queues.get(userId) ?? Promise.resolve()).then(() => attempt(userId, message));
    queues.set(
      userId,
      run.catch(() => {}),
    );
    return run;
  }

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
    if (stage === "web" || entry.delivery) return true;
    return sendToChat(userId, localized);
  }

  return {
    /** Whether the stage reached the user. A request still running is joined, not repeated. */
    deliver(userId: string, message: OutboundMessage, stage: UrgentStage): Promise<boolean> {
      const key = `${userId}:${message.id}:${stage}`;
      let run = running.get(key);
      if (!run) {
        run = deliver(userId, message, stage).finally(() => running.delete(key));
        running.set(key, run);
      }
      return run;
    },
    /** Gives up on due retries nobody asks for, and never sends; run from a timer. */
    async runRetries(): Promise<void> {
      for (const retry of [...refused.values()]) {
        const waitingSince = Math.max(retry.nextAt, retry.askedAt);
        if (deps.now().getTime() - waitingSince < UNASKED_MS) continue;
        retry.nextAt = Infinity;
        await announceFailure(retry.userId, retry.message.id, retry.attempts);
      }
    },
  };
}
