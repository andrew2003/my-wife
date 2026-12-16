import { z } from "zod";

export const MessageClassSchema = z.enum(["urgent", "timed", "question", "digest"]);
export type MessageClass = z.infer<typeof MessageClassSchema>;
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
