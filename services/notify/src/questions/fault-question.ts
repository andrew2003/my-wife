/**
 * The question about a routine fault (spec 12 section 1, ADR 0148). `rules` asks again until the
 * chat takes it, so nothing is queued here: a `timed` message in quiet hours is simply not sent.
 * The sent and refused messages are remembered in memory, as for urgent messages.
 */
import { SETTINGS, type Locale, type OutboundMessage } from "@my-wife/contracts";
import { ChatDeliveryError } from "../action-items/chat-health";
import {
  DEFAULT_RETRY_BACKOFF_SECONDS,
  isInQuietHours,
  type DispatchSettings,
  type Inbox,
} from "../dispatch/dispatcher";
import { renderMessage } from "../i18n";

/** How many sent and refused messages are remembered; technical. */
const REMEMBERED_MAX = 1000;

export function isFaultQuestion(message: OutboundMessage): boolean {
  return message.class === "timed" && !message.isWakeUp && message.id.startsWith("fault-question-");
}

export function createFaultQuestionDelivery(deps: {
  inbox: Inbox;
  now: () => Date;
  locale: (userId: string) => Promise<Locale>;
  settings?: ((userId: string) => Promise<Partial<DispatchSettings>>) | undefined;
  /** True when a linked chat took the message. */
  chat: (userId: string, message: OutboundMessage) => Promise<boolean>;
  onChatRefused: (userId: string) => Promise<void> | undefined;
  log: { warn(obj: object, msg: string): void };
}) {
  const running = new Map<string, Promise<boolean>>();
  const sent = new Set<string>();
  const refused = new Map<string, { attempts: number; nextAt: number }>();

  function remember<V>(map: Map<string, V>, key: string, value: V) {
    if (!map.has(key) && map.size >= REMEMBERED_MAX) map.delete(map.keys().next().value!);
    map.set(key, value);
  }

  /** The time of the fault as the user reads a clock. */
  function localised(message: OutboundMessage, locale: Locale, timeZone: string): OutboundMessage {
    const { occurredAt, ...params } = message.message.params;
    const at = new Date(String(occurredAt));
    if (Number.isNaN(at.getTime())) return { ...message, locale };
    const date = new Intl.DateTimeFormat("en-CA", { timeZone }).format(at);
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(at);
    return {
      ...message,
      locale,
      message: { ...message.message, params: { ...params, date, time } },
    };
  }

  async function attempt(userId: string, message: OutboundMessage): Promise<boolean> {
    const key = `${userId}:${message.id}`;
    if (sent.has(key)) return true;
    let settings: Partial<DispatchSettings>;
    try {
      settings = (await deps.settings?.(userId)) ?? {};
    } catch (err) {
      // Never guess quiet hours: `rules` asks again.
      deps.log.warn({ err }, "quiet hours not read; a fault question waits");
      return false;
    }
    const timeZone = settings.timeZone ?? SETTINGS["calendar.time_zone"].default;
    const question = localised(message, await deps.locale(userId), timeZone);

    const entry = (await deps.inbox.list(userId)).find((e) => e.message.id === message.id);
    if (entry?.delivery) return true;
    if (!entry) {
      await deps.inbox.add(userId, {
        message: question,
        pendingDigest: false,
        // Listed as text: the web has no catalogue for these keys.
        thread: {
          author: "bot",
          text: renderMessage(question.message, question.locale),
          origin: null,
        },
      });
    }

    const quietHours = settings.quietHours ?? SETTINGS["notify.quiet_hours"].default;
    if (isInQuietHours(deps.now(), quietHours, timeZone)) return false;
    const failed = refused.get(key);
    if (failed && deps.now().getTime() < failed.nextAt) return false;
    try {
      if (!(await deps.chat(userId, question))) return false;
    } catch (err) {
      deps.log.warn({ err }, "a fault question was not delivered to the chat");
      if (err instanceof ChatDeliveryError) await deps.onChatRefused(userId);
      const attempts = (failed?.attempts ?? 0) + 1;
      const backoff = DEFAULT_RETRY_BACKOFF_SECONDS;
      const delay = backoff[Math.min(attempts, backoff.length) - 1]!;
      remember(refused, key, { attempts, nextAt: deps.now().getTime() + delay * 1000 });
      return false;
    }
    refused.delete(key);
    if (sent.size >= REMEMBERED_MAX) sent.delete(sent.values().next().value!);
    sent.add(key);
    return true;
  }

  return {
    /** Whether the chat took the question. A request still running is joined, not repeated. */
    deliver(userId: string, message: OutboundMessage): Promise<boolean> {
      const key = `${userId}:${message.id}`;
      let run = running.get(key);
      if (!run) {
        run = attempt(userId, message).finally(() => running.delete(key));
        running.set(key, run);
      }
      return run;
    },
  };
}
