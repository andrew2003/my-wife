import { z } from "zod";
import {
  ChannelKindSchema,
  IdSchema,
  IsoDateTimeSchema,
  MessageRefSchema,
  LocaleSchema,
  ServiceNameSchema,
} from "../common";
import {
  ActionItemKindSchema,
  MessageClassSchema,
  MessageTopicSchema,
  QuestionKindSchema,
  QuestionStateSchema,
} from "./enums";

export const QuestionOptionSchema = z.object({
  /** Stable value; owners match on it, never on display text. */
  value: z.string().min(1),
  /**
   * Historically a locale key, but budget fills it with the category name (user data). Read
   * `label` for display; `labelKey` stays for old writers (ADR 0119).
   */
  labelKey: z.string().min(1),
  /** Literal text to show, in the language it was written in. Notify always fills it on read. */
  label: z.string().min(1).optional(),
});

export const QuestionSchema = z.object({
  id: IdSchema,
  sourceService: ServiceNameSchema,
  kind: QuestionKindSchema,
  options: z.array(QuestionOptionSchema).min(1),
  expiresAt: IsoDateTimeSchema,
  state: QuestionStateSchema,
});
export type Question = z.infer<typeof QuestionSchema>;

/** Names the action item a message or question is about; with the sender it identifies the item. */
export const ActionItemLinkSchema = z.object({
  kind: ActionItemKindSchema,
  ref: z.string().min(1),
});
export type ActionItemLink = z.infer<typeof ActionItemLinkSchema>;

export const OutboundMessageSchema = z.object({
  id: IdSchema,
  class: MessageClassSchema,
  message: MessageRefSchema,
  locale: LocaleSchema,
  sourceService: ServiceNameSchema,
  /** Marks the wake-up message, the only non-urgent one allowed in quiet hours. */
  isWakeUp: z.boolean().default(false),
  /** The action item this message is about; notify stamps `messagedAt` on it when delivered. */
  actionItem: ActionItemLinkSchema.optional(),
  /** Topic for the inbox filters; when absent notify derives it from the sender (ADR 0118). */
  topic: MessageTopicSchema.optional(),
  createdAt: IsoDateTimeSchema,
});
export type OutboundMessage = z.infer<typeof OutboundMessageSchema>;

export const ChannelLinkSchema = z.object({
  id: IdSchema,
  channel: ChannelKindSchema,
  externalId: z.string().min(1),
  linkedAt: IsoDateTimeSchema,
});

/** Neutral shapes the adapter returns; business code never sees grammY or discord.js types. */
export const InboundReplySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("button"),
    questionId: IdSchema,
    value: z.string(),
    externalId: z.string(),
    sentAt: IsoDateTimeSchema,
  }),
  z.object({
    kind: z.literal("text"),
    text: z.string(),
    externalId: z.string(),
    sentAt: IsoDateTimeSchema,
  }),
  z.object({
    kind: z.literal("photo"),
    challengeId: IdSchema.nullable(),
    fileRef: z.string(),
    externalId: z.string(),
    sentAt: IsoDateTimeSchema,
  }),
]);
export type InboundReply = z.infer<typeof InboundReplySchema>;

export const SendResultSchema = z.object({
  externalMessageId: z.string(),
  acceptedAt: IsoDateTimeSchema,
});
export type SendResult = z.infer<typeof SendResultSchema>;

/**
 * One thing the user must act on, as its owning service reports it. It exists while its
 * condition is true; there is no read state and no informational item (ADR 0032).
 */
export const ActionItemReportSchema = z.object({
  kind: ActionItemKindSchema,
  ownerService: ServiceNameSchema,
  /** Id of the thing to act on in the owning service; with `kind` it identifies the item. */
  ref: z.string().min(1),
  title: MessageRefSchema,
  /** When the condition began, if the owner knows; `notify` stamps the first report otherwise. */
  openedAt: IsoDateTimeSchema.optional(),
  /** Overrides the default urgency of the kind (ADR 0058). */
  urgent: z.boolean().optional(),
  dueAt: IsoDateTimeSchema.nullable().default(null),
  /** App route where the item is resolved. */
  link: z.string().startsWith("/"),
});
export type ActionItemReport = z.infer<typeof ActionItemReportSchema>;

/** An open action item as `notify` lists it: always with its opened time and urgency. */
export const ActionItemSchema = ActionItemReportSchema.extend({
  openedAt: IsoDateTimeSchema,
  urgent: z.boolean(),
});
export type ActionItem = z.infer<typeof ActionItemSchema>;
