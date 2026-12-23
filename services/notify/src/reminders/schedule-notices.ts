/**
 * Routine reminders and the weekly review as chat messages (#1385). Both are `timed` messages:
 * quiet hours hold them for a digest, and a failed send is retried by the dispatcher.
 */
import {
  EVENT_SCHEMA_VERSION,
  scheduleEvents,
  SETTINGS,
  type ChannelKind,
  type EventEnvelope,
  type Locale,
  type OutboundMessage,
} from "@my-wife/contracts";
import { randomUUID } from "node:crypto";
import { ChatDeliveryError } from "../action-items/chat-health";
import {
  createDispatcher,
  type DispatchEvent,
  type DispatchSettings,
  type Inbox,
  type InboxEntry,
} from "../dispatch/dispatcher";
import { renderMessage } from "../i18n";
import { createHeldDigest } from "./held-digest";
import type { HeldStore } from "./held-store";

/** The user's delivery settings; what is absent takes the registry default. */
export type NoticeSettings = Partial<DispatchSettings>;

export interface ScheduleNoticeDeps {
  inbox: Inbox;
  /** Messages waiting for a digest; persistent in the deployed service. */
  held: HeldStore;
  now: () => Date;
  locale: (userId: string) => Promise<Locale>;
  settings?: { get(userId: string): Promise<NoticeSettings> };
  /** The chat a message would go to, named in `notify.delivery_failed`. */
  channel: (userId: string) => Promise<ChannelKind | undefined>;
  /** Sends to the linked chat, if any (false without one); throws when the chat refuses. */
  deliver: (userId: string, message: OutboundMessage) => Promise<unknown>;
  publish?: (event: EventEnvelope) => Promise<void>;
  /** The chat refused a message with no tries left. */
  onChatRefused?: (userId: string) => Promise<void>;
  log: { warn(obj: object, msg: string): void };
}

export interface ScheduleNotices {
  /** `routine.reminder_due` and `review.ready`; idempotent per event id. */
  handle(event: EventEnvelope): Promise<void>;
  /** Retries refused messages, then sends the held ones whose digest is due; run from a timer. */
  runRetries(): Promise<void>;
}

/** Day and month of an ISO date, as each language writes it. */
function dayOfMonth(isoDate: string, locale: Locale): string {
  const [, month, day] = isoDate.split("-") as [string, string, string];
  if (locale === "vi") return `${day}/${month}`;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

function contentOf(event: EventEnvelope, locale: Locale) {
  if (event.type === "routine.reminder_due") {
    const { messageKey, params } = scheduleEvents[event.type].parse(event.payload);
    return { ref: { key: messageKey, params }, topic: "routine" as const };
  }
  if (event.type === "review.ready") {
    const { firstDay } = scheduleEvents[event.type].parse(event.payload);
    const params = { date: dayOfMonth(firstDay, locale) };
    return { ref: { key: "schedule.review_ready", params }, topic: "task" as const };
  }
  return null;
}

export function createScheduleNotices(deps: ScheduleNoticeDeps): ScheduleNotices {
  /** Last settings read per user, so a retry does not depend on identity answering again. */
  const lastRead = new Map<string, NoticeSettings>();
  const read = async (userId: string): Promise<NoticeSettings> => {
    try {
      const settings = (await deps.settings?.get(userId)) ?? {};
      lastRead.set(userId, settings);
      return settings;
    } catch (err) {
      // Never guess quiet hours: without an earlier read the event is delivered again later.
      const known = lastRead.get(userId);
      if (!known) throw err;
      return known;
    }
  };

  /** The user of each message still on its way; `notify.delivery_failed` is addressed to them. */
  const owners = new Map<string, string>();

  const publishFor = async (
    userId: string,
    { name, payload }: DispatchEvent,
    error?: unknown,
  ): Promise<void> => {
    // A delivery also fails when, say, the message list cannot be written; that is not the chat.
    if (error instanceof ChatDeliveryError) await deps.onChatRefused?.(userId);
    await deps.publish?.({
      id: randomUUID(),
      type: name,
      occurredAt: deps.now().toISOString(),
      userId,
      schemaVersion: EVENT_SCHEMA_VERSION,
      payload,
    } as EventEnvelope);
  };

  const settingsOf = async (userId: string): Promise<DispatchSettings> => {
    const settings = await read(userId);
    return {
      ...settings,
      quietHours: settings.quietHours ?? SETTINGS["notify.quiet_hours"].default,
      timeZone: settings.timeZone ?? SETTINGS["calendar.time_zone"].default,
    };
  };

  /** Kept for a digest; with no linked chat there is nothing to wait for. */
  const hold = async (userId: string, message: OutboundMessage): Promise<boolean> => {
    if (!(await deps.channel(userId))) return false;
    await deps.held.add(userId, { message, since: deps.now().toISOString() });
    return true;
  };

  const dispatcher = createDispatcher({
    now: deps.now,
    settings: {
      get: async (userId) => {
        const channel = await deps.channel(userId);
        return { ...(await settingsOf(userId)), ...(channel ? { channel } : {}) };
      },
    },
    inbox: {
      // Listed as text: the web has no catalogue for these keys.
      add: async (userId: string, entry: InboxEntry) => {
        // Stored before it is listed, so a failure leaves the event to be handled again.
        const pendingDigest = entry.pendingDigest && (await hold(userId, entry.message));
        await deps.inbox.add(userId, {
          ...entry,
          pendingDigest,
          thread: {
            author: "bot",
            text: renderMessage(entry.message.message, entry.message.locale),
            origin: null,
          },
        });
      },
      list: (userId) => deps.inbox.list(userId),
      pending: (userId) => deps.inbox.pending(userId),
      markDigested: (userId, ids) => deps.inbox.markDigested(userId, ids),
      // A retry that fell due in quiet hours is held like a new message.
      patch: async (userId, id, patch) => {
        if (!patch.pendingDigest) return deps.inbox.patch(userId, id, patch);
        const entry = (await deps.inbox.list(userId)).find((e) => e.message.id === id);
        const pendingDigest = !!entry && (await hold(userId, entry.message));
        await deps.inbox.patch(userId, id, { ...patch, pendingDigest });
      },
      page: (userId, query) => deps.inbox.page(userId, query),
    },
    deliver: async (userId, message) => {
      await deps.deliver(userId, message);
    },
    // Held messages are sent by the held digest below, from their own store.
    deliverDigest: async () => {},
    publish: async (event, error) => {
      const { messageId } = event.payload as { messageId: string };
      const userId = owners.get(messageId);
      owners.delete(messageId);
      if (userId) await publishFor(userId, event, error);
    },
    onDelivered: async (_userId, message) => void owners.delete(message.id),
  });

  const digest = createHeldDigest({
    held: deps.held,
    now: deps.now,
    settings: settingsOf,
    channel: deps.channel,
    deliver: deps.deliver,
    markDigested: (userId, ids) => deps.inbox.markDigested(userId, ids),
    publish: publishFor,
    log: deps.log,
  });

  return {
    async runRetries() {
      await dispatcher.runRetries();
      await digest.run();
    },

    async handle(event) {
      const userId = event.userId;
      const locale = await deps.locale(userId);
      const content = contentOf(event, locale);
      if (!content) return;
      // An unknown key would reach the chat as the key itself.
      if (renderMessage(content.ref, locale) === content.ref.key) {
        deps.log.warn({ key: content.ref.key }, "no text for a notice; dropped");
        return;
      }
      if ((await deps.inbox.list(userId)).some((e) => e.message.id === event.id)) return;
      owners.set(event.id, userId);
      const { deferredToDigest } = await dispatcher.send(userId, {
        id: event.id,
        class: "timed",
        message: content.ref,
        locale,
        sourceService: "schedule",
        topic: content.topic,
        isWakeUp: false,
        createdAt: deps.now().toISOString(),
      });
      if (deferredToDigest) owners.delete(event.id);
    },
  };
}
