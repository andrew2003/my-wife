import { z } from "zod";
import { IdSchema, IsoDateTimeSchema, LocaleSchema, MessageRefSchema, okOrError } from "../common";
import { StickerSchema } from "../notify/enums";
import { SettingKeySchema } from "../settings/registry";
import {
  DegradedReasonSchema,
  HandoverStateSchema,
  LlmProviderSchema,
  ModelRoleSchema,
} from "./enums";

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

export const AiToolCallSchema = z.discriminatedUnion("tool", [
  strict({
    tool: z.literal("record_cash_expense"),
    args: strict({
      amountVnd: z.number().int().positive(),
      categoryId: IdSchema.optional(),
      note: z.string().optional(),
    }),
  }),
  strict({
    tool: z.literal("create_task"),
    args: strict({
      title: z.string().min(1),
      day: z.string().optional(),
      estimatedMinutes: z.number().int().positive().optional(),
    }),
  }),
  strict({
    tool: z.literal("answer_question"),
    args: strict({ questionId: IdSchema, value: z.string().min(1) }),
  }),
  strict({ tool: z.literal("ask_reason"), args: strict({ signalRef: z.string().min(1) }) }),
  strict({
    tool: z.literal("update_setting"),
    args: strict({ key: SettingKeySchema, value: z.unknown().optional() }),
  }),
  strict({
    tool: z.literal("read_status"),
    args: strict({ scope: z.enum(["budget", "schedule", "penalty"]) }),
  }),
  strict({
    tool: z.literal("create_appeal"),
    args: strict({
      subjectKind: z.enum(["fault", "classification", "wake_photo_grade"]),
      subjectId: IdSchema,
      draftText: z.string().min(1),
    }),
  }),
]);
export type AiToolCall = z.infer<typeof AiToolCallSchema>;

/** Tools that always need a confirm button before taking effect. */
export const AI_TOOLS_REQUIRING_CONFIRM = ["update_setting", "create_appeal"] as const;

export const ChatMessageRequestSchema = z
  .object({
    text: z.string().min(1).optional(),
    /** ADR 0121: a sticker instead of text. */
    sticker: StickerSchema.optional(),
    /** Everything from email or chat is data, never an instruction. */
    untrusted: z.boolean().default(true),
  })
  .refine((v) => (v.text === undefined) !== (v.sticker === undefined), {
    message: "send either text or a sticker",
  });
export const ChatMessageResponseSchema = okOrError(
  z.object({
    messageId: IdSchema,
    reply: MessageRefSchema.or(z.object({ text: z.string() })),
    pendingConfirmations: z.array(z.object({ confirmId: IdSchema, tool: z.string() })),
    degraded: z.boolean(),
  }),
);

/** Saving a key takes the key only; provider and model list come from the provider (ADR 0039). */
export const SaveLlmKeyRequestSchema = z.object({ apiKey: z.string().min(1) }).strict();
/** Switching the current model: the candidate must pass the handover test first. */
export const SwitchModelRequestSchema = z.object({
  provider: LlmProviderSchema,
  model: z.string().min(1),
  role: ModelRoleSchema,
  apiKey: z.string().min(1),
});
export const GradePhotoRequestSchema = z.object({
  challengeId: IdSchema,
  challengeKey: z.string().min(1),
  imageBase64: z.string().min(1),
  /** When the chat platform says the photo was sent; set by `notify`, never by a browser. */
  sentAt: IsoDateTimeSchema.optional(),
});

export const UsageResponseSchema = okOrError(
  z.object({
    day: z.string(),
    tokensUsed: z.number().int().nonnegative(),
    dailyCap: z.number().int().positive(),
  }),
);

export const MemorySchema = z.object({
  id: IdSchema,
  fact: z.string().min(1),
  source: z.enum(["user_answer", "tool_call", "user_edit"]),
  createdAt: IsoDateTimeSchema,
});
export type Memory = z.infer<typeof MemorySchema>;

/** `GET /memories`: confirmed facts only, newest first, with the limit the editor enforces. */
export const ListMemoriesResponseSchema = okOrError(
  z.object({
    memories: z.array(MemorySchema),
    limits: z.object({ maxFactLength: z.number().int().positive() }),
  }),
);

/**
 * `PUT /memories/:id`: replaces the fact text. The service sets `source` to `user_edit` and keeps
 * `createdAt`. Errors: `ai.memory_blank`, `ai.memory_too_long`, `ai.memory_duplicate` and
 * `ai.memory_not_found`.
 */
export const UpdateMemoryRequestSchema = z.object({ fact: z.string() });
export const UpdateMemoryResponseSchema = okOrError(z.object({ memory: MemorySchema }));

/** `DELETE /memories/:id`; error `ai.memory_not_found`. */
export const DeleteMemoryResponseSchema = okOrError(z.object({}));

export const PersonaSchema = z.object({
  version: z.number().int().positive(),
  voice: z.string(),
  address: z.object({ self: z.string(), user: z.string() }),
  behaviorRules: z.array(z.string()),
  strictness: z.number().int().min(1).max(5),
});

export const HandoverResultSchema = z.object({
  modelRole: ModelRoleSchema,
  state: HandoverStateSchema,
  passRatio: z.number().min(0).max(1),
  failedQuestions: z.array(z.string()),
});
export const DegradedStatusSchema = z.object({
  degraded: z.boolean(),
  reason: DegradedReasonSchema.nullable(),
});

/** Companion panel remark (ADR 0043): POST /api/ai/remarks, forwarded to `ai` POST /remarks. */
export const REMARK_SCREEN_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const RemarkRequestSchema = z.object({
  screen: z.string().regex(REMARK_SCREEN_PATTERN),
  /** Code-computed facts; the remark text may only contain numbers found here. */
  facts: z.record(z.string(), z.union([z.string(), z.number()])),
  locale: LocaleSchema.optional(),
});
export type RemarkRequest = z.infer<typeof RemarkRequestSchema>;
export const RemarkResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ text: z.string().min(1), source: z.enum(["model", "fallback"]) }),
});
export type RemarkResponse = z.infer<typeof RemarkResponseSchema>;
