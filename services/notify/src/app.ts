import { randomUUID } from "node:crypto";
import type { AppConfig } from "@my-wife/config";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  ConfirmChannelRequestSchema,
  ConnectDiscordBotRequestSchema,
  ConnectTelegramBotRequestSchema,
  AnswerQuestionRequestSchema,
  type ActionItem,
  InboxQuerySchema,
  RecordThreadEntryRequestSchema,
  IdSchema,
  IsoDateSchema,
  type MessageRef,
  MessageRefSchema,
  LocaleSchema,
  type Locale,
  PushSubscriptionRequestSchema,
  SyncActionItemsRequestSchema,
  UnsubscribeSchema,
  type CommandDefinition,
  EVENT_SCHEMA_VERSION,
  type EventEnvelope,
  AWAITING_ANSWER_STATES,
  type MessageTopic,
  type Sticker,
  type Question,
  type OutboundMessage,
  OutboundMessageSchema,
  SETTINGS,
} from "@my-wife/contracts";
import { createUrgentDelivery, URGENT_STAGES, type UrgentSettings } from "./urgent/urgent-messages";
import type { PhotoHandoff } from "./channels/channel-service";
import { topicOf } from "./topic";
import { answeredFacts } from "./questions/answered";
import { optionLabel, renderMessage } from "./i18n";
import { PhotoTooLargeError } from "./channels/photo-download";
import { wakeButton, wakeButtonDay } from "./wake/wake-button";
import { UserToldError, type DetachGrading } from "./wake/wake-photo";
import type { ActionItemService } from "./action-items/action-item-service";
import {
  COLLECTION_DEADLINE_MS,
  createActionItemCollector,
  withDeadline,
  type ActionItemSources,
} from "./action-items/collector";
import { calendarProblemMessage } from "./action-items/calendar-problem-message";
import { ChatDeliveryError, createChatHealth } from "./action-items/chat-health";
import { createFaultQuestionDelivery, isFaultQuestion } from "./questions/fault-question";
import { createHeldQuestions, QUESTION_MESSAGE_PREFIX } from "./questions/held-questions";
import { checkinMessage, isCheckinQuestion, isClosedCheckin } from "./questions/routine-checkin";
import { createScheduleNotices, type NoticeSettings } from "./reminders/schedule-notices";
import { InMemoryHeldStore, type HeldStore } from "./reminders/held-store";
import { suggestCommands } from "./commands/menu";
import type { AiChat, AiChatMessage } from "./commands/ai-chat";
import { splitChatText } from "./channels/chat-text";
import { isForwardedMessage } from "./channels/telegram";
import { isBotDirectMessage } from "./channels/discord";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import { markMessagedOnDelivery } from "./action-items/messaged-on-delivery";
import { inboxKey, InMemoryInbox, type Inbox, type InboxEntry } from "./dispatch/dispatcher";
import {
  closeResolvedQuestion,
  InMemoryQuestionStore,
  isCarryOverQuestion,
  QuestionService,
  type QuestionStore,
} from "./questions/question-service";
import { InvalidBotCredentialError, type TelegramBotService } from "./channels/telegram-bots";
import { type DiscordBotService } from "./channels/discord-bots";
import { LinkCodeError, type ConfirmFailure } from "./channels/link-code";
import { InvalidPushEndpointError, type PushService } from "./push/push-service";

export const SERVICE_NAME = "notify";

export type NotifyDeps = ServiceDeps & {
  /** Web push; without it the push routes answer `notify.push_unavailable`. */
  push?: PushService;
  /** Per-user Telegram bots (ADR 0022); routes are mounted only when given. */
  telegramBots?: TelegramBotService;
  /** Action items ("To do") and the digest rule; routes are mounted only when given. */
  actionItems?: ActionItemService;
  /**
   * Collects the items no owner pushes (rules and budget facts, open questions) on every read of the list
   * and on `refreshActionItems` (ADR 0142, 0144); needs `actionItems`.
   */
  collectActionItems?: ActionItemSources;
  /** Per-user Discord bots behind signed interaction webhooks (ADR 0022); mounted only when given. */
  discordBots?: DiscordBotService;
  /** Takes a photo of an open photo request; without it chat photos are ignored. */
  /** A returned message is the reason the photo is not checked; an error asks for it again. */
  /** With `detach` it may return early and leave the grading, with its outcome, to the app. */
  wakePhotos?: (photo: PhotoHandoff, detach?: DetachGrading) => Promise<MessageRef | void>;
  /** Tells schedule that the I-am-up button of `day` was tapped; without it taps are ignored. */
  wakeCheckin?: (userId: string, day: string, tappedAt: string) => Promise<void>;
  /** schedule's open wake challenge of today, for a photo that no held request explains. */
  openWakeChallenge?: (userId: string) => Promise<string | null>;
  /** Message history behind `GET /inbox`; defaults to an in-memory inbox. */
  inbox?: Inbox;
  /** Messages and questions held by quiet hours; defaults to memory. */
  heldMessages?: HeldStore;
  /** Joins the question of a question message; defaults to an in-memory store. */
  questionStore?: QuestionStore;
  /** Sends an event to the bus; without it replies and expiry are not announced. */
  publish?: (event: EventEnvelope) => Promise<void>;
  /** The user's command definitions (built-ins with overrides plus custom); enables autocomplete. */
  commandSource?: (userId: string) => Promise<CommandDefinition[]>;
  /** Answers text written in a linked chat (ai); without it such text is ignored. */
  chat?: AiChat;
  /** Time is a parameter so it can be simulated; defaults to the system clock. */
  now?: () => Date;
  /** The user's profile language; without it, or when it fails, `UI_LANGUAGE` is used. */
  userLocale?: (userId: string) => Promise<Locale>;
  /**
   * Quiet hours, time zone and retries of routine and review messages, and the retries and
   * minimum gap of urgent ones; registry defaults without it.
   */
  dispatchSettings?: { get(userId: string): Promise<NoticeSettings & UrgentSettings> };
};

const INBOX_MAX_PAGE = 100;
const CURSOR_PATTERN = /^[0-9TZ:.+-]+\|.+$/;

const SUGGEST_QUERY_MAX = 64;
const DIGEST_KEY = /^notify\.digest\.(morning|evening)$/;

/** The digest kind named by the message key (ADR 0119); null for every other message. */
function digestKindOf(message: OutboundMessage): "morning" | "evening" | null {
  if (message.class !== "digest") return null;
  return (DIGEST_KEY.exec(message.message.key)?.[1] as "morning" | "evening" | undefined) ?? null;
}

/** The accepted answer of a question item with the label of the chosen option (ADR 0119). */
function answerOf(entry: InboxEntry, question: Question | null, locale: Locale) {
  if (!entry.answer) return null;
  const option = question?.options.find((o) => o.value === entry.answer?.value);
  return {
    ...entry.answer,
    label: option ? optionLabel(option, locale) : entry.answer.value,
  };
}

const CONFIRM_STATUS: Record<ConfirmFailure, number> = {
  invalid_code: 400,
  code_expired: 400,
  too_many_attempts: 429,
  event_unavailable: 503,
};

/** Handler of `POST /channels/<kind>/confirm` `{ code }`: the user types the bot's code (ADR 0068). */
function confirmHandler(confirm: (userId: string, code: string) => Promise<void>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const body = ConfirmChannelRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_code" } });
    }
    try {
      await confirm(userId, body.data.code);
    } catch (err) {
      if (!(err instanceof LinkCodeError)) throw err;
      return reply
        .code(CONFIRM_STATUS[err.reason])
        .send({ ok: false, error: { code: `notify.${err.reason}` } });
    }
    return { ok: true, data: { linked: true } };
  };
}

/** How many chat updates are remembered; a platform redelivers within minutes. */
const SEEN_UPDATES_MAX = 1000;
/** Photo gradings that may outlive their webhook; each holds up to a photo (10 MiB) in memory. */
const MAX_DETACHED_GRADINGS = 4;

type ChatSender = Pick<TelegramBotService, "linkedChatId" | "deliver">;

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: NotifyDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });
  const inbox = deps.inbox ?? new InMemoryInbox();
  const questionStore = deps.questionStore ?? new InMemoryQuestionStore();
  const chatBots = [deps.telegramBots, deps.discordBots].filter((b) => b !== undefined);
  const chatHealth =
    deps.actionItems &&
    createChatHealth({
      actionItems: deps.actionItems,
      log: (err) => app.log.warn({ err }, "could not record the state of the chat bot"),
    });
  /** Sends to the first chat that takes the message and records which one it was. */
  const deliverToChat = async (userId: string, message: OutboundMessage, question?: Question) => {
    for (const bots of chatBots) {
      const taken = await bots.deliver(userId, message, question).catch((err: unknown) => {
        throw new ChatDeliveryError(err);
      });
      if (!taken) continue;
      await chatHealth?.restored(userId);
      const delivery = bots === deps.discordBots ? "discord" : "telegram";
      // The chat has the message: a failed write must not make the caller send it again.
      await inbox
        .patch(userId, message.id, { delivery })
        .catch((err: unknown) => app.log.warn({ err }, "could not record where a message went"));
      return true;
    }
    return false;
  };
  /** Adds one thread item (user message or bot reply); false when the id is already there. */
  const recordThread = async (
    userId: string,
    entry: {
      id: string;
      author: "bot" | "user";
      text: string;
      origin?: "web" | "telegram" | "discord";
      topic?: MessageTopic;
      sticker?: Sticker;
      createdAt: string;
      key?: string;
      params?: Record<string, string | number | boolean>;
    },
  ): Promise<boolean> => {
    if ((await inbox.list(userId)).some((e) => e.message.id === entry.id)) return false;
    await inbox.add(userId, {
      pendingDigest: false,
      thread: {
        author: entry.author,
        text: entry.text,
        origin: entry.origin ?? null,
        ...(entry.sticker ? { sticker: entry.sticker } : {}),
      },
      message: {
        id: entry.id,
        class: "reply",
        message: {
          key:
            entry.key ?? (entry.author === "user" ? "notify.thread.user" : "notify.thread.reply"),
          params: entry.params ?? {},
        },
        locale: config.uiLanguage,
        sourceService: "notify",
        isWakeUp: false,
        ...(entry.topic ? { topic: entry.topic } : {}),
        createdAt: entry.createdAt,
      },
    });
    return true;
  };
  const collector =
    deps.actionItems &&
    deps.collectActionItems &&
    createActionItemCollector({
      ...deps.collectActionItems,
      actionItems: deps.actionItems,
      questions: questionStore,
      now: deps.now ?? (() => new Date()),
      timeZoneOf: async (userId) => (await deps.dispatchSettings?.get(userId))?.timeZone,
      log: app.log,
    });
  app.decorate("refreshActionItems", async (userId: string) => collector?.refresh(userId));
  app.decorate("onPenaltyIssued", async (event: EventEnvelope) => collector?.penaltyIssued(event));
  const markLinked = deps.actionItems && markMessagedOnDelivery(deps.actionItems);
  const heldMessages = deps.heldMessages ?? new InMemoryHeldStore();
  const onQuestionDelivered =
    markLinked &&
    (async (userId: string, message: OutboundMessage) => {
      await markLinked(userId, message);
      await collector?.refreshQuestions(userId);
    });
  const heldQuestions = createHeldQuestions({
    held: heldMessages,
    store: questionStore,
    now: deps.now ?? (() => new Date()),
    settings: deps.dispatchSettings && ((userId) => deps.dispatchSettings!.get(userId)),
    linked: async (userId) => (await channelOf(userId)) !== undefined,
    deliver: deliverToChat,
    onDelivered: async (userId, message) => onQuestionDelivered?.(userId, message),
    onRefused: async (userId, err) => {
      if (err instanceof ChatDeliveryError) await chatHealth?.failed(userId);
    },
    log: app.log,
  });
  const questions = new QuestionService({
    store: questionStore,
    clock: { now: deps.now ?? (() => new Date()) },
    defaultLocale: config.uiLanguage,
    publish: async (event) => {
      if (!deps.publish) return;
      const userId = event.userId ?? event.context?.userId;
      if (!userId) throw new Error(`${event.name} has no owner to publish for`);
      await deps.publish({
        id: randomUUID(),
        type: event.name,
        occurredAt: (deps.now ?? (() => new Date()))().toISOString(),
        userId,
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload: event.payload,
      } as EventEnvelope);
    },
    deliver: async (userId, asked, question) => {
      let message = asked;
      if (isCheckinQuestion(question)) {
        const checkin = checkinMessage(asked, await localeOf(userId));
        message = checkin.message;
        const thread = { author: "bot" as const, text: checkin.text, origin: null };
        await inbox.add(userId, { message, pendingDigest: false, thread });
      } else {
        await inbox.add(userId, { message, pendingDigest: false });
      }
      if (await heldQuestions.hold(userId, message)) return "held";
      try {
        if (await deliverToChat(userId, message, question)) return;
      } catch (err) {
        // A question is not sent again, so one refusal uses up its tries.
        if (err instanceof ChatDeliveryError) await chatHealth?.failed(userId);
        throw err;
      }
      // Thrown so the question is marked inbox only: no linked chat, or no chat channel wired.
      throw new Error("no linked chat channel");
    },
    onDelivered: onQuestionDelivered,
    logError: (err) => app.log.error({ err }, "could not record an answer in the thread"),
    // The answer is the user's message in the thread; the owner's confirmation is the reply.
    onAnswered: async ({ userId, questionId, value, answeredAt, origin }) => {
      await inbox.patch(userId, `${QUESTION_MESSAGE_PREFIX}${questionId}`, {
        answer: { value, channel: origin },
      });
      const record = await questionStore.get(questionId);
      const { label, topic } = answeredFacts(record?.question, value, config.uiLanguage);
      const entries = await inbox.list(userId);
      const asked = entries.find((e) => e.message.id === `${QUESTION_MESSAGE_PREFIX}${questionId}`);
      const amount = asked?.message.message.params?.amountVnd;
      const amountParams: Record<string, number> =
        typeof amount === "number" ? { amountVnd: amount } : {};
      const at = Date.parse(answeredAt);
      const stamp = Number.isNaN(at) ? new Date() : new Date(at);
      const id = randomUUID();
      await recordThread(userId, {
        id: `thread-answer-${id}`,
        author: "user",
        text: label,
        origin,
        topic,
        createdAt: stamp.toISOString(),
      });
      // `schedule` answers a check-in or a carry-over itself: only it knows whether it counted.
      if (isCheckinQuestion(record?.question) || isCarryOverQuestion(record?.question)) return;
      await recordThread(userId, {
        id: `thread-confirm-${id}`,
        author: "bot",
        text: "",
        createdAt: new Date(stamp.getTime() + 1).toISOString(),
        key: "notify.thread.answer_confirmed",
        params: { value, label, ...amountParams },
        topic,
      });
    },
  });
  // A bot message sent by notify itself (the action item digest): recorded in the inbox, then
  // sent to the linked chat when there is one. Never throws for a missing chat: it returns whether
  // a chat took the message.
  app.decorate("deliverOutbound", async (userId: string, message: OutboundMessage) => {
    // A retried message keeps its id, so it is listed once, with what the retry says and in its
    // first place.
    const listed = (await inbox.list(userId)).find((e) => e.message.id === message.id);
    if (listed) {
      const { createdAt } = listed.message;
      await inbox.patch(userId, message.id, { message: { ...message, createdAt } });
    } else {
      await inbox.add(userId, { message, pendingDigest: false });
    }
    return deliverToChat(userId, message);
  });
  app.decorate("digestGivenUp", async (userId: string, err: unknown) => {
    if (err instanceof ChatDeliveryError) await chatHealth?.failed(userId);
  });
  const localeOf = async (userId: string): Promise<Locale> => {
    try {
      return (await deps.userLocale?.(userId)) ?? config.uiLanguage;
    } catch (err) {
      app.log.warn({ err }, "could not read the user's locale");
      return config.uiLanguage;
    }
  };
  const channelOf = async (userId: string) => {
    for (const bots of chatBots) {
      if ((await bots.linkedChatId(userId)) === undefined) continue;
      return bots === deps.discordBots ? "discord" : "telegram";
    }
    return undefined;
  };
  const notices = createScheduleNotices({
    inbox,
    held: heldMessages,
    now: deps.now ?? (() => new Date()),
    locale: localeOf,
    settings: deps.dispatchSettings,
    channel: channelOf,
    deliver: deliverToChat,
    publish: deps.publish,
    onChatRefused: (userId) => chatHealth?.failed(userId) ?? Promise.resolve(),
    log: app.log,
  });
  app.decorate("onScheduleNotice", async (event: EventEnvelope) => notices.handle(event));
  app.decorate("onUserUpdated", async (event: EventEnvelope) => {
    const userId = event.userId;
    if (event.type !== "user.updated" || !userId) return;
    const { changedKeys } = event.payload as { changedKeys: string[] };
    if (!changedKeys.includes("monitor.urgent_min_gap_minutes")) return;
    // A failed read fails the event, which is then delivered again.
    const asked = (await deps.dispatchSettings?.get(userId))?.urgentMinGapMinutes;
    const effective = SETTINGS["monitor.urgent_min_gap_minutes"].default;
    if (asked === undefined || asked <= effective) return;
    const key = "notify.settings.urgent_gap_capped";
    const params = { asked, effective };
    await recordThread(userId, {
      id: `urgent-gap-capped-${event.id}`,
      author: "bot",
      text: renderMessage({ key, params }, await localeOf(userId)),
      createdAt: (deps.now ?? (() => new Date()))().toISOString(),
      key,
      params,
    });
  });
  const urgent = createUrgentDelivery({
    inbox,
    push: deps.push,
    now: deps.now ?? (() => new Date()),
    locale: localeOf,
    settings: deps.dispatchSettings && ((userId) => deps.dispatchSettings!.get(userId)),
    chat: deliverToChat,
    channel: channelOf,
    onChatRefused: (userId) => chatHealth?.failed(userId),
    publishFailed: (userId, payload) =>
      deps.publish?.({
        id: randomUUID(),
        type: "notify.delivery_failed",
        occurredAt: (deps.now ?? (() => new Date()))().toISOString(),
        userId,
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload,
      } as EventEnvelope),
    log: app.log,
  });
  const faultQuestions = createFaultQuestionDelivery({
    inbox,
    now: deps.now ?? (() => new Date()),
    locale: localeOf,
    settings: deps.dispatchSettings && ((userId) => deps.dispatchSettings!.get(userId)),
    chat: deliverToChat,
    onChatRefused: (userId) => chatHealth?.failed(userId),
    log: app.log,
  });
  app.decorate("runNoticeRetries", async () => {
    await urgent.runRetries();
    await notices.runRetries();
    await heldQuestions.run();
  });
  /**
   * `POST /channels/<kind>/test`: one message to that channel, at once even in quiet hours because
   * the user asked for it, and not retried because the user sees the outcome (ADR 0136).
   */
  const testHandler =
    (kind: "telegram" | "discord", bots: ChatSender) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const notLinked = { ok: false, error: { code: "notify.not_linked" } };
      if ((await bots.linkedChatId(userId)) === undefined) {
        return reply.code(409).send(notLinked);
      }
      const message: OutboundMessage = {
        id: `channel-test-${randomUUID()}`,
        class: "timed",
        message: { key: "notify.test_message", params: {} },
        locale: await localeOf(userId),
        sourceService: "notify",
        isWakeUp: false,
        createdAt: (deps.now ?? (() => new Date()))().toISOString(),
      };
      // Listed in Messages whether or not the chat takes it (spec 31 section 1).
      await inbox.add(userId, { message, pendingDigest: false });
      let delivered = false;
      try {
        delivered = await bots.deliver(userId, message);
      } catch (err) {
        app.log.warn({ err }, `${kind} test message was not delivered`);
      }
      if (!delivered) {
        return reply.code(502).send({ ok: false, error: { code: "notify.not_delivered" } });
      }
      await chatHealth?.restored(userId);
      await inbox.patch(userId, message.id, { delivery: kind });
      return { ok: true, data: { delivered: true } };
    };

  /** A tap that schedule could not take is answered, so the user knows to tap again. */
  const checkInWake = async (userId: string, day: string, tappedAt: string): Promise<void> => {
    if (!deps.wakeCheckin) return;
    try {
      await deps.wakeCheckin(userId, day, tappedAt);
    } catch (err) {
      app.log.warn({ err }, "could not record the wake check-in");
      const retry = await scheduleMessage(userId, {
        key: "routine.wake_button_retry",
        params: {},
      });
      try {
        await deliverToChat(userId, retry);
      } catch (error) {
        app.log.warn({ err: error }, "could not answer the wake button");
      }
    }
  };

  const answerPhoto = async (userId: string, ref: MessageRef): Promise<void> => {
    try {
      await deliverToChat(userId, await scheduleMessage(userId, ref));
    } catch (error) {
      app.log.warn({ err: error }, "could not answer a chat photo");
    }
  };

  /** Says in the chat why a handed over photo did not get through; never rejects. */
  const settlePhoto = async (userId: string, handOver: () => Promise<MessageRef | void>) => {
    try {
      const refusal = await handOver();
      if (refusal) await answerPhoto(userId, refusal);
    } catch (err) {
      // Failing the webhook would make the channel send the same photo again.
      app.log.warn(
        { errorName: err instanceof Error ? err.name : "unknown" },
        "could not hand over a chat photo",
      );
      if (!(err instanceof UserToldError)) {
        await answerPhoto(userId, { key: "routine.wake_photo_resend", params: {} });
      }
    }
  };

  /** Gradings that run after their webhook was acknowledged. */
  const photoGradings = new Set<Promise<void>>();
  const detachGrading =
    (userId: string): DetachGrading =>
    (grading) => {
      // Full: the webhook waits for this one, which holds the platform back.
      if (photoGradings.size >= MAX_DETACHED_GRADINGS) return false;
      const task: Promise<void> = settlePhoto(userId, () => grading).finally(
        () => void photoGradings.delete(task),
      );
      photoGradings.add(task);
      return true;
    };

  /** One after the other per user, so that answers keep the order of the messages. */
  const chatQueue = new Map<string, Promise<void>>();
  const sendChatText = async (
    userId: string,
    bots: (typeof chatBots)[number],
    key: string,
    text = "",
  ) => {
    for (const part of key === "notify.chat.reply" ? splitChatText(text) : [""]) {
      const taken = await bots.deliver(userId, {
        id: `chat-${randomUUID()}`,
        class: "reply",
        message: { key, params: { text: part } },
        locale: await localeOf(userId),
        sourceService: "notify",
        isWakeUp: false,
        createdAt: (deps.now ?? (() => new Date()))().toISOString(),
      });
      if (taken) await chatHealth?.restored(userId);
    }
  };
  /** Ids of the text and photo updates taken, oldest first; in memory, like the queue. */
  const seenUpdates = new Set<string>();
  const updateKey = (userId: string, channel: string, update: unknown): string | undefined => {
    const { update_id, id } = update as { update_id?: unknown; id?: unknown };
    const updateId = channel === "telegram" ? update_id : id;
    // Each user has their own bot, so the id is unique per user and channel.
    return updateId === undefined ? undefined : `${channel}:${userId}:${String(updateId)}`;
  };
  const seenBefore = (key: string | undefined): boolean => {
    if (key === undefined) return false;
    if (seenUpdates.has(key)) return true;
    seenUpdates.add(key);
    if (seenUpdates.size > SEEN_UPDATES_MAX) seenUpdates.delete(seenUpdates.values().next().value!);
    return false;
  };
  // Not awaited by the webhook: a model takes longer than a chat waits, and an update it sends
  // again would be answered, and recorded, twice.
  const answerLater = (
    userId: string,
    bots: (typeof chatBots)[number],
    message: Omit<AiChatMessage, "userId">,
  ) => {
    const chat = deps.chat!;
    const next = (chatQueue.get(userId) ?? Promise.resolve()).then(async () => {
      try {
        const answer = await chat({ userId, ...message });
        if (answer === null) await sendChatText(userId, bots, "notify.chat.unavailable");
        else await sendChatText(userId, bots, "notify.chat.reply", answer);
      } catch (err) {
        app.log.warn(
          { errorName: err instanceof Error ? err.name : "unknown" },
          "could not answer a chat message",
        );
      }
    });
    chatQueue.set(userId, next);
  };
  const chatIdle = async () => void (await Promise.all([...chatQueue.values(), ...photoGradings]));
  app.decorate("chatIdle", chatIdle);
  app.addHook("onClose", chatIdle);

  // A tap on a button of a linked chat answers the question; the first reply wins. A photo answers
  // the open photo request of that chat. Text goes to the user's model.
  for (const bots of chatBots) {
    bots.onLinkedUpdate(async (userId, update) => {
      const channel = await bots.channelFor(userId);
      const reply = await channel?.parseReply(update);
      if (!channel || !reply) return;
      // A reply from a chat identity other than the linked one is ignored.
      if (reply.externalId !== (await bots.linkedChatId(userId))) return;
      const context = {
        channel: bots === deps.discordBots ? ("discord" as const) : ("telegram" as const),
        externalId: reply.externalId,
        userId,
      };
      if (reply.kind === "text") {
        if (!deps.chat || reply.text.trim() === "") return;
        // A platform may deliver an update again; answering it would record and bill it twice.
        if (seenBefore(updateKey(userId, context.channel, update))) return;
        // Others can write in a server channel; the answers hold the user's own data.
        if (bots === deps.discordBots && !isBotDirectMessage(update)) {
          await sendChatText(userId, bots, "notify.chat.direct_only").catch((err: unknown) =>
            app.log.warn({ err }, "could not answer in a server channel"),
          );
          return;
        }
        answerLater(userId, bots, {
          text: reply.text,
          channel: context.channel,
          untrusted: context.channel === "telegram" && isForwardedMessage(update),
        });
        return;
      }
      if (reply.kind === "button") {
        const day = wakeButtonDay(reply.questionId);
        if (day !== undefined) {
          await checkInWake(userId, day, reply.sentAt);
          return;
        }
        const answered = await questions.answer(
          userId,
          reply.questionId,
          reply.value,
          "chat",
          reply.sentAt,
          context,
        );
        const tappedAt = new Date(reply.sentAt);
        if (
          !answered &&
          isClosedCheckin(await questionStore.get(reply.questionId), userId, tappedAt)
        ) {
          await sendChatText(userId, bots, "routine.checkin_closed").catch((err: unknown) =>
            app.log.warn({ err }, "could not answer a late check-in"),
          );
        }
        return;
      }
      // A photo nobody asked for is not even downloaded.
      const { wakePhotos } = deps;
      if (!wakePhotos) return;
      // A platform may deliver a photo again; grading it twice uses up one of the user's photos.
      // It is marked before any work, so one that arrives during the first grading is dropped too.
      const key = updateKey(userId, context.channel, update);
      if (seenBefore(key)) return;
      /** The photo was lost before a grade: the same update delivered again is handled again. */
      const forget = () => void (key !== undefined && seenUpdates.delete(key));
      await settlePhoto(userId, async () => {
        try {
          const challengeId = reply.challengeId ?? (await deps.openWakeChallenge?.(userId));
          if (!challengeId) return forget();
          let tooLarge = false;
          let lost = false;
          // Empty when the download failed: schedule must still learn that a photo was sent.
          const bytes = await channel.receivePhoto(reply).catch((error: unknown) => {
            tooLarge = error instanceof PhotoTooLargeError;
            // The same file would be too large again.
            lost = !tooLarge;
            return new Uint8Array();
          });
          const detach = detachGrading(userId);
          const answer = await wakePhotos(
            {
              ...context,
              bytes,
              ...(tooLarge ? { tooLarge } : {}),
              challengeId,
              sentAt: reply.sentAt,
            },
            (grading) => {
              void grading.catch(forget);
              return detach(grading);
            },
          );
          if (lost) forget();
          return answer;
        } catch (error) {
          forget();
          throw error;
        }
      });
    });
  }

  /**
   * Internal (never reachable through the gateway): monitor's urgent message. It passes quiet
   * hours, and `delivered` is false until the stage asked for reached the user.
   */
  app.post("/internal/messages", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const body = (req.body ?? {}) as { message?: unknown; channel?: unknown };
    const message = OutboundMessageSchema.safeParse(body.message);
    const stage = URGENT_STAGES.find((s) => s === body.channel);
    if (!message.success || message.data.class !== "urgent" || !stage) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_request" } });
    }
    return { ok: true, data: { delivered: await urgent.deliver(userId, message.data, stage) } };
  });

  /**
   * Internal (never reachable through the gateway): `rules` asks for the reason of a routine fault.
   * `delivered` is its proof of asking: true only once a chat took the message (ADR 0148).
   */
  app.post("/internal/fault-questions", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const message = OutboundMessageSchema.safeParse(
      (req.body as { message?: unknown } | null)?.message,
    );
    if (!message.success || !isFaultQuestion(message.data)) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_request" } });
    }
    return { ok: true, data: { delivered: await faultQuestions.deliver(userId, message.data) } };
  });

  // Internal (never reachable through the gateway): schedule asks for the wake photo and replies.
  const scheduleMessage = async (userId: string, ref: OutboundMessage["message"]) => ({
    id: randomUUID(),
    class: "timed" as const,
    message: ref,
    locale: await localeOf(userId),
    sourceService: "schedule" as const,
    isWakeUp: false,
    createdAt: (deps.now ?? (() => new Date()))().toISOString(),
  });
  app.post("/internal/wake/photo-requests", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const body = (req.body ?? {}) as { message?: unknown; challengeId?: unknown };
    const ref = MessageRefSchema.safeParse(body.message);
    const challengeId = IdSchema.safeParse(body.challengeId);
    if (!ref.success || !challengeId.success) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_request" } });
    }
    const message = { ...(await scheduleMessage(userId, ref.data)), isWakeUp: true };
    for (const bots of chatBots) {
      const target = await bots.linkedChatId(userId);
      const channel = target === undefined ? undefined : await bots.channelFor(userId);
      if (target === undefined || !channel) continue;
      await channel.sendPhotoRequest(target, message, challengeId.data);
      return { ok: true, data: { sent: true } };
    }
    return reply.code(409).send({ ok: false, error: { code: "notify.not_linked" } });
  });
  // The wake message: with the I-am-up button, or plain. A wake-up message passes quiet hours.
  app.post("/internal/wake/messages", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const body = (req.body ?? {}) as { message?: unknown; day?: unknown; button?: unknown };
    const ref = MessageRefSchema.safeParse(body.message);
    const day = IsoDateSchema.safeParse(body.day);
    if (!ref.success || !day.success || typeof body.button !== "boolean") {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_request" } });
    }
    const id = `wake-${body.button ? "button" : "reminder"}-${userId}-${day.data}`;
    const message = { ...(await scheduleMessage(userId, ref.data)), id, isWakeUp: true };
    // Listed in Messages as text (spec 31 section 1), once however often it is retried.
    await recordThread(userId, {
      id,
      author: "bot",
      text: renderMessage(ref.data, message.locale),
      topic: "routine",
      createdAt: message.createdAt,
      key: ref.data.key,
    });
    const button = body.button
      ? wakeButton(day.data, (deps.now ?? (() => new Date()))())
      : undefined;
    // A button nobody received must not count: schedule retries and judges only a sent one.
    const sent = await deliverToChat(userId, message, button);
    if (button && !sent) {
      return reply.code(409).send({ ok: false, error: { code: "notify.not_linked" } });
    }
    return { ok: true, data: { sent } };
  });
  app.post("/internal/wake/replies", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const ref = MessageRefSchema.safeParse((req.body as { message?: unknown } | null)?.message);
    if (!ref.success) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_request" } });
    }
    const message = await scheduleMessage(userId, ref.data);
    for (const bots of chatBots) {
      if (!(await bots.deliver(userId, message))) continue;
      await chatHealth?.restored(userId);
      return { ok: true, data: { sent: true } };
    }
    return reply.code(409).send({ ok: false, error: { code: "notify.not_linked" } });
  });
  // schedule's answer to a check-in or carry-over button: listed in Messages once and sent to the chat.
  app.post("/internal/routine/replies", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    }
    const body = (req.body ?? {}) as { id?: unknown; message?: unknown };
    const id = IdSchema.safeParse(body.id);
    const ref = MessageRefSchema.safeParse(body.message);
    if (!id.success || !ref.success) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_request" } });
    }
    const message = { ...(await scheduleMessage(userId, ref.data)), id: id.data };
    const listed = await recordThread(userId, {
      id: id.data,
      author: "bot",
      text: renderMessage(ref.data, message.locale),
      topic: ref.data.key.startsWith("schedule.carry_over.") ? "task" : "routine",
      createdAt: message.createdAt,
      key: ref.data.key,
      params: ref.data.params,
    });
    if (listed) await deliverToChat(userId, message);
    return { ok: true, data: { recorded: listed } };
  });
  app.decorate("onAsk", async (event: EventEnvelope) => questions.handleEvent(event));
  app.decorate("runQuestionExpiry", async () => questions.expireDue());
  app.decorate("onAnomalyResolved", async (event: EventEnvelope) =>
    closeResolvedQuestion(questionStore, event),
  );
  {
    const questionOf = async (userId: string, entry: InboxEntry) => {
      const { id, class: cls } = entry.message;
      if (cls !== "question" || !id.startsWith(QUESTION_MESSAGE_PREFIX)) return null;
      const record = await questionStore.get(id.slice(QUESTION_MESSAGE_PREFIX.length));
      return record && record.userId === userId ? record.question : null;
    };
    const withLabels = (question: Question | null): Question | null =>
      question && {
        ...question,
        options: question.options.map((o) => ({
          ...o,
          label: optionLabel(o, config.uiLanguage),
        })),
      };

    // Reply from the web inbox; the first valid reply from any channel wins (idempotent).
    app.post("/questions/answer", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const parsed = AnswerQuestionRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_answer" } });
      }
      const { questionId, value } = parsed.data;
      const record = await questionStore.get(questionId);
      if (!record || record.userId !== userId) {
        return reply.code(404).send({ ok: false, error: { code: "notify.question_not_found" } });
      }
      let accepted: boolean;
      try {
        accepted = await questions.answer(userId, questionId, value, "web");
      } catch {
        return reply.code(503).send({ ok: false, error: { code: "notify.answer_unavailable" } });
      }
      const state = (await questionStore.get(questionId))?.question.state ?? record.question.state;
      return { ok: true, data: { state, accepted } };
    });

    // Internal: ai and the chat adapters record the user's text and the bot's reply (ADR 0117).
    app.post("/thread/entries", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const parsed = RecordThreadEntryRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_thread_entry" } });
      }
      return { ok: true, data: { recorded: await recordThread(userId, parsed.data) } };
    });

    // Newest first, keyset-paginated; `nextCursor` is opaque and null on the last page.
    app.get("/inbox", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const raw = req.query as Record<string, string | undefined>;
      if (raw.limit !== undefined && !/^\d+$/.test(raw.limit)) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_query" } });
      }
      // Larger limits are clamped to the cap rather than refused.
      const limit =
        raw.limit === undefined ? undefined : Math.min(Number(raw.limit), INBOX_MAX_PAGE);
      const parsed = InboxQuerySchema.safeParse({ ...raw, limit });
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_query" } });
      }
      const q = parsed.data;
      let after: string | null = null;
      if (q.cursor !== undefined && q.cursor !== "") {
        after = Buffer.from(q.cursor, "base64url").toString("utf8");
        if (!CURSOR_PATTERN.test(after)) {
          return reply.code(400).send({ ok: false, error: { code: "notify.invalid_cursor" } });
        }
      }
      const page = await inbox.page(userId, {
        limit: q.limit,
        after,
        accept: async (entry) => {
          if (q.service !== undefined && entry.message.sourceService !== q.service) return false;
          if (q.class !== undefined && entry.message.class !== q.class) return false;
          if (q.topic !== undefined && topicOf(entry.message) !== q.topic) return false;
          if (q.awaitingAnswer !== undefined) {
            const state = (await questionOf(userId, entry))?.state;
            const open = state !== undefined && AWAITING_ANSWER_STATES.includes(state as never);
            if (open !== q.awaitingAnswer) return false;
          }
          if (q.state !== undefined && (await questionOf(userId, entry))?.state !== q.state) {
            return false;
          }
          return true;
        },
      });
      const items = await Promise.all(
        page.items.map(async (entry) => ({
          id: entry.message.id,
          class: entry.message.class,
          messageKey: entry.message.message.key,
          params: entry.message.message.params,
          question: withLabels(await questionOf(userId, entry)),
          createdAt: entry.message.createdAt,
          author: entry.thread?.author ?? ("bot" as const),
          text: entry.thread?.text || null,
          origin: entry.thread?.origin ?? null,
          sticker: entry.thread?.sticker ?? null,
          topic: topicOf(entry.message),
          delivery: entry.thread ? null : (entry.delivery ?? ("inbox" as const)),
          digestKind: digestKindOf(entry.message),
          answer: answerOf(entry, await questionOf(userId, entry), config.uiLanguage),
        })),
      );
      const last = page.items[page.items.length - 1];
      const nextCursor =
        page.next === null || !last
          ? null
          : Buffer.from(inboxKey(last.message)).toString("base64url");
      return { ok: true, data: { items, nextCursor } };
    });
  }

  const actionItems = deps.actionItems;
  if (actionItems) {
    const userOf = (h: unknown) => (typeof h === "string" && h !== "" ? h : null);
    /**
     * Puts a calendar problem into Messages once, when its item opens. In quiet hours nothing is
     * pushed to the chat and the item stays unmentioned, so the next digest names it.
     */
    const announce = async (userId: string, opened: ActionItem[]) => {
      const now = (deps.now ?? (() => new Date()))();
      for (const item of opened) {
        const message = calendarProblemMessage(userId, item, config.uiLanguage, now);
        if (!message) continue;
        try {
          await inbox.add(userId, { message, pendingDigest: false });
          if (await actionItems.isQuiet(userId)) continue;
          // Unmarked when no chat takes it, so the next digest names it (#1674).
          if (await deliverToChat(userId, message)) await actionItems.markMessaged(userId, item);
        } catch (err) {
          // The item is stored; a failed message must not fail the report.
          app.log.error({ err }, "could not announce a calendar problem");
        }
      }
    };
    app.get("/action-items", async (req, reply) => {
      const userId = userOf(req.headers["x-user-id"]);
      if (!userId)
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      if (collector) {
        const deadline = deps.collectActionItems?.deadlineMs ?? COLLECTION_DEADLINE_MS;
        await withDeadline(collector.refresh(userId), deadline);
      }
      return { ok: true, data: await actionItems.view(userId) };
    });
    app.put("/action-items", async (req, reply) => {
      const userId = userOf(req.headers["x-user-id"]);
      if (!userId)
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      const parsed = SyncActionItemsRequestSchema.safeParse(req.body);
      if (
        !parsed.success ||
        parsed.data.items.some((i) => i.ownerService !== parsed.data.ownerService)
      ) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_action_items" } });
      }
      const opened = await actionItems.sync(userId, parsed.data.ownerService, parsed.data.items);
      await announce(userId, opened);
      return { ok: true, data: { count: parsed.data.items.length } };
    });
  }

  const commandSource = deps.commandSource;
  if (commandSource) {
    // In-app chat autocomplete: suggestions for a bare `/prefix`.
    app.get("/commands/suggest", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const query = req.query as Record<string, unknown>;
      const locale = LocaleSchema.safeParse(query.locale ?? "vi");
      if (typeof query.q !== "string" || query.q.length > SUGGEST_QUERY_MAX || !locale.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_query" } });
      }
      const defs = await commandSource(userId);
      return { ok: true, data: { items: suggestCommands(query.q, defs, locale.data) } };
    });
  }

  const telegramBots = deps.telegramBots;
  if (telegramBots) {
    // The response never contains the bot token or the webhook secret.
    app.post("/channels/telegram", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const credentials = ConnectTelegramBotRequestSchema.safeParse(req.body);
      if (!credentials.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
      }
      try {
        const data = await telegramBots.connect(userId, credentials.data);
        return reply.code(201).send({ ok: true, data });
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) {
          return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
        }
        throw err;
      }
    });

    app.get("/channels/telegram", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      return { ok: true, data: await telegramBots.status(userId) };
    });

    app.post(
      "/channels/telegram/confirm",
      confirmHandler(async (userId, code) => {
        await telegramBots.confirm(userId, code);
        // The new link replaces the one that failed.
        await chatHealth?.restored(userId);
      }),
    );

    app.post("/channels/telegram/test", testHandler("telegram", telegramBots));

    // One route per user: the secret path segment identifies the user's bot, so it is not logged.
    app.post("/webhooks/telegram/:secret", { logLevel: "silent" }, async (req, reply) => {
      const { secret } = req.params as { secret: string };
      const token = req.headers["x-telegram-bot-api-secret-token"];
      const known = await telegramBots.handleWebhook(
        secret,
        req.body,
        typeof token === "string" ? token : undefined,
      );
      if (!known) return reply.code(404).send({ ok: false, error: { code: "notify.not_found" } });
      return { ok: true };
    });
  }

  const discordBots = deps.discordBots;
  if (discordBots) {
    // The response never contains the bot token; the interactions URL is shown once at connect.
    app.post("/channels/discord", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const credentials = ConnectDiscordBotRequestSchema.safeParse(req.body);
      if (!credentials.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
      }
      try {
        const data = await discordBots.connect(userId, credentials.data);
        return reply.code(201).send({ ok: true, data });
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) {
          return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
        }
        throw err;
      }
    });

    app.get("/channels/discord", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      return { ok: true, data: await discordBots.status(userId) };
    });

    app.post(
      "/channels/discord/confirm",
      confirmHandler(async (userId, code) => {
        await discordBots.confirm(userId, code);
        await chatHealth?.restored(userId);
      }),
    );

    app.post("/channels/discord/test", testHandler("discord", discordBots));

    // Interactions are signed over the exact body, so this scope keeps the body as text.
    void app.register(async (scope) => {
      scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) =>
        done(null, body),
      );
      scope.post("/webhooks/discord/:secret", { logLevel: "silent" }, async (req, reply) => {
        const { secret } = req.params as { secret: string };
        const header = (name: string) => {
          const value = req.headers[name];
          return typeof value === "string" ? value : undefined;
        };
        const result = await discordBots.handleInteraction(secret, {
          signature: header("x-signature-ed25519"),
          timestamp: header("x-signature-timestamp"),
          rawBody: typeof req.body === "string" ? req.body : "",
        });
        if (result.status === 404) {
          return reply.code(404).send({ ok: false, error: { code: "notify.not_found" } });
        }
        if (result.status === 401) {
          return reply.code(401).send({ ok: false, error: { code: "notify.invalid_signature" } });
        }
        return result.body;
      });
    });
  }

  const push = deps.push;
  const userOfPush = (header: unknown) => (typeof header === "string" && header ? header : null);
  /** The signed-in user and the push service, or the refusal already sent. */
  const pushContext = (req: FastifyRequest, reply: FastifyReply) => {
    const userId = userOfPush(req.headers["x-user-id"]);
    if (!userId) {
      void reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
    } else if (!push) {
      void reply.code(503).send({ ok: false, error: { code: "notify.push_unavailable" } });
    } else {
      return { userId, push };
    }
    return null;
  };

  // Only the public key: the private key stays inside the push service.
  app.get("/push/public-key", async (req, reply) => {
    const ctx = pushContext(req, reply);
    if (!ctx) return reply;
    return { ok: true, data: { publicKey: ctx.push.publicKey } };
  });

  app.post("/push/subscriptions", async (req, reply) => {
    const ctx = pushContext(req, reply);
    if (!ctx) return reply;
    const parsed = PushSubscriptionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_subscription" } });
    }
    try {
      const { id } = await ctx.push.subscribe(ctx.userId, parsed.data);
      return reply.code(201).send({ ok: true, data: { id } });
    } catch (err) {
      if (err instanceof InvalidPushEndpointError) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_subscription" } });
      }
      throw err;
    }
  });

  app.delete("/push/subscriptions", async (req, reply) => {
    const ctx = pushContext(req, reply);
    if (!ctx) return reply;
    const parsed = UnsubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: "notify.invalid_subscription" } });
    }
    await ctx.push.unsubscribe(ctx.userId, parsed.data.endpoint);
    return reply.code(204).send();
  });
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Consumer of `ask.*`; creates the question once per question id. Wired by main.ts. */
    onAsk: (event: EventEnvelope) => Promise<void>;
    /** Resolves once every chat message taken so far is answered. */
    chatIdle: () => Promise<void>;
    runQuestionExpiry: () => Promise<number>;
    /** Collects the user's action items from their sources. Wired by main.ts. */
    refreshActionItems: (userId: string) => Promise<void>;
    /** Records a notify bot message in the inbox and sends it to the linked chat, if any. */
    deliverOutbound: (userId: string, message: OutboundMessage) => Promise<boolean>;
    /** Told when the action item digest is given up; records a chat that refused it. */
    digestGivenUp: (userId: string, err: unknown) => Promise<void>;
    /** Consumer of `anomaly.resolved`; closes the pending chat question. Wired by main.ts. */
    onAnomalyResolved: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `routine.reminder_due` and `review.ready`. Wired by main.ts. */
    onScheduleNotice: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `penalty.issued`: the time the penalty became due. Wired by main.ts. */
    onPenaltyIssued: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `user.updated`: says when a saved setting is not applied as it is. */
    onUserUpdated: (event: EventEnvelope) => Promise<void>;
    /** Retries refused messages and sends what quiet hours held: the digest and the questions. */
    runNoticeRetries: () => Promise<void>;
  }
}
