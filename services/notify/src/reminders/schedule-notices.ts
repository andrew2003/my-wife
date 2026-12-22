/**
 * Routine reminders and the weekly review as chat messages (#1385). Both are `timed` messages:
 * quiet hours hold them, and a failed send is retried by the dispatcher.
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
import {
  createDispatcher,
  type DispatchSettings,
  type Inbox,
  type InboxEntry,
} from "../dispatch/dispatcher";
import { renderMessage } from "../i18n";

/** The user's delivery settings; what is absent takes the registry default. */
export type NoticeSettings = Partial<DispatchSettings>;

export interface ScheduleNoticeDeps {
  inbox: Inbox;
  now: () => Date;
  locale: (userId: string) => Promise<Locale>;
  settings?: { get(userId: string): Promise<NoticeSettings> };
  /** The chat a message would go to, named in `notify.delivery_failed`. */
  channel: (userId: string) => Promise<ChannelKind | undefined>;
  /** Sends to the linked chat, if any; throws when the chat refuses. */
  deliver: (userId: string, message: OutboundMessage) => Promise<unknown>;
  publish?: (event: EventEnvelope) => Promise<void>;
  log: { warn(obj: object, msg: string): void };
}

export interface ScheduleNotices {
  /** `routine.reminder_due` and `review.ready`; idempotent per event id. */
  handle(event: EventEnvelope): Promise<void>;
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

  const dispatcher = createDispatcher({
    now: deps.now,
    settings: {
      get: async (userId) => {
        const settings = await read(userId);
        const channel = await deps.channel(userId);
        return {
          ...settings,
          quietHours: settings.quietHours ?? SETTINGS["notify.quiet_hours"].default,
          timeZone: settings.timeZone ?? SETTINGS["calendar.time_zone"].default,
          ...(channel ? { channel } : {}),
        };
      },
    },
    inbox: {
      // Listed as text: the web has no catalogue for these keys.
      add: (userId: string, entry: InboxEntry) =>
        deps.inbox.add(userId, {
          ...entry,
          thread: {
            author: "bot",
            text: renderMessage(entry.message.message, entry.message.locale),
            origin: null,
          },
        }),
      list: (userId) => deps.inbox.list(userId),
      pending: (userId) => deps.inbox.pending(userId),
      markDigested: (userId, ids) => deps.inbox.markDigested(userId, ids),
      patch: (userId, id, patch) => deps.inbox.patch(userId, id, patch),
      page: (userId, query) => deps.inbox.page(userId, query),
    },
    deliver: async (userId, message) => {
      await deps.deliver(userId, message);
    },
    // Digests of held messages are not sent from here.
    deliverDigest: async () => {},
    publish: async ({ name, payload }) => {
      const message = payload as { messageId: string };
      const userId = owners.get(message.messageId);
      owners.delete(message.messageId);
      if (!userId) return;
      await deps.publish?.({
        id: randomUUID(),
        type: name,
        occurredAt: deps.now().toISOString(),
        userId,
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload,
      } as EventEnvelope);
    },
    onDelivered: async (_userId, message) => void owners.delete(message.id),
  });

  return {
    runRetries: () => dispatcher.runRetries(),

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
