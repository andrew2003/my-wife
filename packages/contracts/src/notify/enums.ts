import { z } from "zod";

export const MessageClassSchema = z.enum(["urgent", "timed", "question", "digest", "reply"]);
export type MessageClass = z.infer<typeof MessageClassSchema>;
/** Topic of a message in the inbox, decided by the sender (ADR 0118). `other` shows only under All. */
export const MessageTopicSchema = z.enum(["task", "money", "routine", "other"]);
export type MessageTopic = z.infer<typeof MessageTopicSchema>;
/** Question states that count as an open question the user can still answer. */
export const AWAITING_ANSWER_STATES = ["created", "delivered", "delivered_inbox_only"] as const;
export const QuestionStateSchema = z.enum([
  "created",
  "delivered",
  "delivered_inbox_only",
  "answered",
  "expired",
  "cancelled",
]);
export type QuestionState = z.infer<typeof QuestionStateSchema>;
export const DeliveryChannelSchema = z.enum(["telegram", "discord", "web_push", "inbox"]);
export const DigestKindSchema = z.enum(["morning", "evening"]);
export const ChannelHealthSchema = z.enum(["healthy", "unhealthy"]);
export const QuestionKindSchema = z.enum([
  "budget_category",
  "routine_checkin",
  "carry_over",
  "supervision_taper",
  "other",
]);

/** Kinds of action item ("To do"); see docs/spec/31-notify.md section 4, ADR 0032 and ADR 0058. */
export const ActionItemKindSchema = z.enum([
  "fault_pending_reason",
  "penalty_due",
  "transaction_unassigned",
  "template_confirmation",
  "balance_mismatch",
  "cycle_funding",
  "commitment_unsigned",
  "channel_unhealthy",
  "setup_incomplete",
  "question_open",
  "task_late",
  "calendar_not_connected",
]);
export type ActionItemKind = z.infer<typeof ActionItemKindSchema>;

/** ADR 0121: the stickers of the web picker; the art stays private in the web. */
export const StickerSchema = z.enum(["bear_hug", "cheer", "puzzled", "sleepy"]);
export type Sticker = z.infer<typeof StickerSchema>;
/** Who wrote an inbox item (ADR 0117). */
export const InboxAuthorSchema = z.enum(["bot", "user"]);
/** Where the user wrote a message: the site or a linked chat (ADR 0117). */
export const InboxOriginSchema = z.enum(["web", "telegram", "discord"]);

/** Where a bot message reached the user; `inbox` means only the site, after a failed delivery (ADR 0119). */
export const InboxDeliverySchema = z.enum(["telegram", "discord", "inbox"]);
