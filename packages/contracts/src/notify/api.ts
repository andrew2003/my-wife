import { z } from "zod";
import {
  ChannelKindSchema,
  IdSchema,
  IsoDateTimeSchema,
  MessageRefSchema,
  okOrError,
} from "../common";
import {
  ActionItemSchema,
  ActionItemReportSchema,
  QuestionSchema,
  ChannelLinkSchema,
  OutboundMessageSchema,
} from "./entities";
import {
  DigestKindSchema,
  InboxAuthorSchema,
  InboxDeliverySchema,
  InboxOriginSchema,
  MessageClassSchema,
  MessageTopicSchema,
  QuestionStateSchema,
  StickerSchema,
} from "./enums";

export const SendMessageRequestSchema = OutboundMessageSchema.omit({ id: true, createdAt: true });
export const SendMessageResponseSchema = okOrError(
  z.object({ messageId: IdSchema, deferredToDigest: z.boolean() }),
);

export const CreateQuestionRequestSchema = QuestionSchema.omit({
  id: true,
  state: true,
  expiresAt: true,
}).extend({
  questionId: IdSchema,
  expiresAt: IsoDateTimeSchema.optional(),
  subjectRef: z.string().min(1),
});

/** Reply from the web inbox; chat replies arrive through the adapter. Idempotent. */
export const AnswerQuestionRequestSchema = z.object({
  questionId: IdSchema,
  value: z.string().min(1),
});
export const AnswerQuestionResponseSchema = okOrError(
  z.object({ state: QuestionStateSchema, accepted: z.boolean() }),
);

export const InboxQuerySchema = z.object({
  service: z.string().optional(),
  state: QuestionStateSchema.optional(),
  class: MessageClassSchema.optional(),
  /** ADR 0118: only messages of this topic. */
  topic: MessageTopicSchema.optional(),
  /** ADR 0118: `true` keeps only open questions (created, delivered, delivered_inbox_only). */
  awaitingAnswer: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional(),
  cursor: z.string().optional(),
  limit: z.number().int().positive().max(100).default(50),
});
/** The answer to a question item (ADR 0119). */
export const InboxAnswerSchema = z.object({
  value: z.string().min(1),
  /** Literal label of the chosen option. */
  label: z.string().min(1),
  /** Where the answer came from. */
  channel: InboxOriginSchema,
});
export const InboxItemSchema = z.object({
  id: IdSchema,
  class: MessageClassSchema,
  messageKey: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  question: QuestionSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  /** ADR 0118: decided by the sender; `other` is shown only under All. */
  topic: MessageTopicSchema.default("other"),
  /** ADR 0117: the user's own messages and the bot's replies are part of the thread. */
  author: InboxAuthorSchema.default("bot"),
  /** Free text of a user message or a bot reply; null for every other item. */
  text: z.string().nullable().default(null),
  /** Where a user message was written; null for a bot item. */
  origin: InboxOriginSchema.nullable().default(null),
  /** ADR 0119: where a bot message reached the user; null for a user message. */
  delivery: InboxDeliverySchema.nullable().default(null),
  /** ADR 0119: `morning` or `evening` for a digest item, otherwise null. */
  digestKind: DigestKindSchema.nullable().default(null),
  /** ADR 0119: the answer of an answered question, otherwise null. */
  answer: InboxAnswerSchema.nullable().default(null),
  /** ADR 0121: the sticker of a sticker message (its `text` is the sticker name), otherwise null. */
  sticker: StickerSchema.nullable().default(null),
});
export const InboxResponseSchema = okOrError(
  z.object({ items: z.array(InboxItemSchema), nextCursor: z.string().nullable() }),
);

/**
 * Internal route (ai, chat adapters): records one thread entry for the user in the inbox.
 * A `user` entry needs its origin; a `bot` entry is a reply. Idempotent on `id`.
 */
export const RecordThreadEntryRequestSchema = z
  .object({
    id: IdSchema,
    author: InboxAuthorSchema,
    text: z.string().min(1).max(4000),
    origin: InboxOriginSchema.optional(),
    topic: MessageTopicSchema.optional(),
    /** ADR 0121: set on a sticker entry; `text` then carries the sticker name. */
    sticker: StickerSchema.optional(),
    createdAt: IsoDateTimeSchema,
  })
  .refine((v) => (v.author === "user") === (v.origin !== undefined), {
    message: "origin is required for a user entry and forbidden for a bot entry",
  });
export const RecordThreadEntryResponseSchema = okOrError(z.object({ recorded: z.boolean() }));

export const LinkChannelRequestSchema = z.object({ channel: ChannelKindSchema });
export const LinkChannelResponseSchema = okOrError(
  z.object({ userToken: z.string().min(1), link: ChannelLinkSchema.nullable() }),
);

// Per-user chat bots (ADR 0022, ADR 0068). No response carries a token or a link code.
const BotFieldSchema = z.string().min(1).max(256);
export const LinkCodeSchema = z.string().regex(/^\d{6}$/);

/**
 * `POST /channels/{telegram,discord}/test` (ADR 0136), no body. Errors: `notify.not_linked` (409),
 * `notify.not_delivered` (502).
 */
export const SendTestMessageResponseSchema = okOrError(z.object({ delivered: z.literal(true) }));

export const ConnectTelegramBotRequestSchema = z.object({
  botToken: BotFieldSchema,
  botUsername: BotFieldSchema,
});
export const ConnectTelegramBotResponseSchema = okOrError(
  z.object({ botUsername: z.string().min(1) }),
);
export const TelegramChannelStatusResponseSchema = okOrError(
  z.object({ connected: z.boolean(), linked: z.boolean(), botUsername: z.string().nullable() }),
);

export const ConnectDiscordBotRequestSchema = z.object({
  botToken: BotFieldSchema,
  applicationId: BotFieldSchema,
  publicKey: BotFieldSchema,
});
export const ConnectDiscordBotResponseSchema = okOrError(
  z.object({ applicationId: z.string().min(1), interactionsUrl: z.string().url() }),
);
export const DiscordChannelStatusResponseSchema = okOrError(
  z.object({ connected: z.boolean(), linked: z.boolean(), applicationId: z.string().nullable() }),
);

/** The user types the code the bot sent; confirming links the chat it was sent to. */
export const ConfirmChannelRequestSchema = z.object({ code: LinkCodeSchema });
export const ConfirmChannelResponseSchema = okOrError(z.object({ linked: z.literal(true) }));

export const PushSubscriptionRequestSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});
/** `DELETE /push/subscriptions`: the device to forget; answered with 204 and no body (ADR 0124). */
export const UnsubscribeSchema = PushSubscriptionRequestSchema.pick({ endpoint: true });
/** The answer names the stored subscription only; endpoint and keys are never returned. */
export const PushSubscriptionResponseSchema = okOrError(z.object({ id: IdSchema }));
/** The VAPID public key the browser subscribes with; the private key is never served (ADR 0069). */
export const PushPublicKeyResponseSchema = okOrError(z.object({ publicKey: z.string().min(1) }));

/** An owning service reports its complete current set; items missing from it are resolved. */
export const SyncActionItemsRequestSchema = z.object({
  ownerService: ActionItemSchema.shape.ownerService,
  items: z.array(ActionItemReportSchema).max(500),
});
/** An open item as the To do screen reads it (ADR 0115). Defaults keep older payloads valid. */
export const ActionItemViewSchema = ActionItemSchema.extend({
  /**
   * When the bot last messaged about this item, on its own or in an action-item digest (ADR 0134);
   * null when it never did.
   */
  messagedAt: IsoDateTimeSchema.nullable().default(null),
  /** True when the next digest would mention the item (spec 31 section 4), decided by notify. */
  inNextDigest: z.boolean().default(false),
});
export type ActionItemView = z.infer<typeof ActionItemViewSchema>;

export const NextDigestSchema = z.object({
  itemCount: z.number().int().positive(),
  message: MessageRefSchema,
});
export type NextDigest = z.infer<typeof NextDigestSchema>;

export const ActionItemsResponseSchema = okOrError(
  z.object({
    items: z.array(ActionItemViewSchema),
    /** Items resolved since local midnight in `calendar.time_zone`. */
    doneTodayCount: z.number().int().nonnegative().default(0),
    /** The digest that would be sent now; null when nothing would be sent. */
    nextDigest: NextDigestSchema.nullable().default(null),
  }),
);
