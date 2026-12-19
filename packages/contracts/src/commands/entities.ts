import { z } from "zod";
import { ChannelKindSchema, IdSchema, LocaleSchema, MessageRefSchema } from "../common";

/** Command names and aliases, unique per user across both (ADR 0016). */
export const COMMAND_NAME_PATTERN = /^[a-z0-9_]{1,32}$/;
export const CommandNameSchema = z.string().regex(COMMAND_NAME_PATTERN);

/** Channels a command can arrive from: the chat adapters and the in-app chat. */
export const CommandChannelSchema = z.union([ChannelKindSchema, z.literal("web")]);
export type CommandChannel = z.infer<typeof CommandChannelSchema>;

export const CommandKindSchema = z.enum(["builtin", "prompt", "mood", "shortcut"]);
export type CommandKind = z.infer<typeof CommandKindSchema>;

export const CustomCommandKindSchema = z.enum(["prompt", "mood", "shortcut"]);

export const MoodTagSchema = z.enum(["happy", "sad", "tired", "stressed", "angry"]);
export type MoodTag = z.infer<typeof MoodTagSchema>;

export const CommandResultStatusSchema = z.enum(["ok", "refused", "needs_confirmation", "unknown", "disabled"]);
export type CommandResultStatus = z.infer<typeof CommandResultStatusSchema>;

/** Editable text per locale; one or two sentences. */
export const CommandDescriptionSchema = z.object({
  vi: z.string().min(1).max(500),
  en: z.string().min(1).max(500),
});

export const CommandArgSpecSchema = z.object({
  name: z.string().min(1),
  required: z.boolean().default(false),
  hint: z.string().optional(),
});

const distinctNames = (v: { name: string; aliases: string[] }) =>
  new Set([v.name, ...v.aliases]).size === v.aliases.length + 1;
const DISTINCT_MESSAGE = "name and aliases must be distinct";

export const CommandDefinitionSchema = z
  .object({
    id: IdSchema,
    kind: CommandKindSchema,
    name: CommandNameSchema,
    aliases: z.array(CommandNameSchema).max(10).default([]),
    /** Locale-file key for built-ins that ship default descriptions. */
    descriptionKey: z.string().min(1).optional(),
    /** User text; overrides the key when present. */
    description: CommandDescriptionSchema.optional(),
    enabled: z.boolean(),
    /** Only AI commands pass text to the model. */
    ai: z.boolean(),
    builtin: z.boolean(),
    args: z.array(CommandArgSpecSchema).default([]),
  })
  .refine((v) => v.descriptionKey !== undefined || v.description !== undefined, {
    message: "a description key or description text is required",
    path: ["description"],
  })
  .refine(distinctNames, { message: DISTINCT_MESSAGE, path: ["aliases"] });
export type CommandDefinition = z.infer<typeof CommandDefinitionSchema>;

const customBase = {
  name: CommandNameSchema,
  aliases: z.array(CommandNameSchema).max(10).default([]),
  description: CommandDescriptionSchema,
  enabled: z.boolean().default(true),
};

/** Input for creating or replacing a custom command. A custom command reaches only what built-ins reach. */
export const CustomCommandInputSchema = z
  .discriminatedUnion("kind", [
    z.object({
      ...customBase,
      kind: z.literal("prompt"),
      template: z.string().min(1).max(2000).refine((t) => t.includes("{text}"), "template must contain {text}"),
    }),
    z.object({ ...customBase, kind: z.literal("mood"), expressionKey: z.string().min(1).max(64) }),
    z.object({
      ...customBase,
      kind: z.literal("shortcut"),
      targetCommandId: IdSchema,
      presetArgs: z.array(z.string()).default([]),
    }),
  ])
  .superRefine((v, ctx) => {
    if (!distinctNames(v)) ctx.addIssue({ code: "custom", message: DISTINCT_MESSAGE, path: ["aliases"] });
  });
export type CustomCommandInput = z.infer<typeof CustomCommandInputSchema>;

/** A parsed inbound command. `rawText` is untrusted and never copied into events. */
export const CommandInvocationSchema = z.object({
  channel: CommandChannelSchema,
  userId: IdSchema,
  rawText: z.string().startsWith("/").max(4000),
  resolvedCommandId: IdSchema.optional(),
  args: z.array(z.string()),
  locale: LocaleSchema,
});
export type CommandInvocation = z.infer<typeof CommandInvocationSchema>;

export const CommandResultSchema = z.object({
  status: CommandResultStatusSchema,
  reply: MessageRefSchema,
});
export type CommandResult = z.infer<typeof CommandResultSchema>;

/** Per-user edits of built-ins. Absent fields keep the shipped default. */
export const CommandOverrideSchema = z
  .object({
    commandId: IdSchema,
    enabled: z.boolean().optional(),
    name: CommandNameSchema.optional(),
    aliases: z.array(CommandNameSchema).max(10).optional(),
    description: CommandDescriptionSchema.optional(),
  })
  .refine((v) => v.name === undefined || v.aliases === undefined || distinctNames({ name: v.name, aliases: v.aliases }), {
    message: DISTINCT_MESSAGE,
    path: ["aliases"],
  });

export const CommandSettingsSchema = z.object({
  overrides: z.array(CommandOverrideSchema),
  custom: z.array(CustomCommandInputSchema),
});
export type CommandSettings = z.infer<typeof CommandSettingsSchema>;

/** One entry of the menu registered with Telegram and Discord (description max 256 chars). */
export const CommandMenuEntrySchema = z.object({
  command: CommandNameSchema,
  description: z.string().min(1).max(256),
});
export type CommandMenuEntry = z.infer<typeof CommandMenuEntrySchema>;

/** `GET /commands/custom` response of the ai service. */
export const ListCustomCommandsResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ custom: z.array(CustomCommandInputSchema) }),
});

/** Error codes of the custom command routes (registry checks plus request and lookup errors). */
export const CommandRouteErrorSchema = z.enum([
  "invalid_request",
  "not_found",
  "duplicate_name",
  "shortcut_loop",
  "unknown_target",
  "unknown_command",
  "too_many_custom",
]);

/** Failure reply of `POST`, `PUT` and `DELETE /commands/custom` and `POST /commands/custom/try`. */
export const CommandRouteErrorResponseSchema = z.object({
  ok: z.literal(false),
  error: CommandRouteErrorSchema,
});

/** Success reply of `POST`, `PUT` and `DELETE /commands/custom` and `POST /commands/custom/try`. */
export const CustomCommandMutationResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({}),
});

/** `PUT /commands/custom/:name` replaces the named command with this body in one step. */
export const ReplaceCustomCommandRequestSchema = CustomCommandInputSchema;

/** Groups of the shipped system commands, in the order the settings screen shows them. */
export const SystemCommandGroupSchema = z.enum(["control", "capture", "summary", "mood", "rules"]);
export type SystemCommandGroup = z.infer<typeof SystemCommandGroupSchema>;

export const SystemCommandSchema = z.object({
  id: IdSchema,
  name: CommandNameSchema,
  aliases: z.array(CommandNameSchema).max(10),
  /** Locale-file key of the shipped description. */
  descriptionKey: z.string().min(1),
  enabled: z.boolean(),
  group: SystemCommandGroupSchema,
});
export type SystemCommand = z.infer<typeof SystemCommandSchema>;

/** `GET /commands/system` response of the ai service. */
export const ListSystemCommandsResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ commands: z.array(SystemCommandSchema) }),
});

/** `GET /commands/definitions` response of the ai service: the user's whole registry in order. */
export const ListCommandDefinitionsResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ commands: z.array(CommandDefinitionSchema) }),
});

/** One entry of the in-app chat autocomplete (`GET /commands/suggest` of notify). */
export const CommandSuggestionSchema = z.object({
  name: CommandNameSchema,
  /** The alias the typed prefix matched, when it was not the primary name. */
  matchedAs: CommandNameSchema.optional(),
  description: z.string(),
});
export type CommandSuggestion = z.infer<typeof CommandSuggestionSchema>;

export const CommandSuggestResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ items: z.array(CommandSuggestionSchema) }),
});
