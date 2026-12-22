import { z } from "zod";
import {
  ConsentKindSchema,
  IdSchema,
  IsoDateTimeSchema,
  LocaleSchema,
} from "../common";
import { ModelRoleSchema, LlmProviderSchema, LlmKeyTestResultSchema } from "../ai/enums";
import {
  AccountStateSchema,
  FeatureFlagSchema,
  IncidentStateSchema,
  RoleSchema,
} from "./enums";

export const UserSchema = z.object({
  id: IdSchema,
  email: z.string().email(),
  state: AccountStateSchema,
  role: RoleSchema,
  locale: LocaleSchema,
  lastSeenAt: IsoDateTimeSchema.nullable(),
});

export const ConsentRecordSchema = z.object({
  kind: ConsentKindSchema,
  textVersion: z.number().int().positive(),
  grantedAt: IsoDateTimeSchema,
  revokedAt: IsoDateTimeSchema.nullable(),
});

/** When a stored key was last tested and what came of it. */
export const LlmKeyTestSchema = z
  .object({ at: IsoDateTimeSchema, result: LlmKeyTestResultSchema })
  .strict();
export type LlmKeyTest = z.infer<typeof LlmKeyTestSchema>;

/** What any API returns about a stored key. There is deliberately no secret field. */
export const LlmKeyViewSchema = z
  .object({
    provider: LlmProviderSchema,
    model: z.string().min(1),
    keyId: z.string().min(1),
    valid: z.boolean(),
    role: ModelRoleSchema,
    /** Null or absent for a key with no recorded test (ADR 0135). `ai` always sends it. */
    lastTest: LlmKeyTestSchema.nullable().optional(),
    /**
     * Last four characters of the key, stored apart from it when it was saved (ADR 0140). Null or
     * absent when there is no hint: a key saved earlier, or one too short. `ai` always sends it.
     */
    lastFour: z.string().length(4).nullable().optional(),
  })
  .strict();
export type LlmKeyView = z.infer<typeof LlmKeyViewSchema>;

/** One address on the sign-in allowlist (spec 40 section 1, spec 50 section 2). */
export const AllowlistEntrySchema = z.object({
  email: z.string().email(),
  addedAt: IsoDateTimeSchema,
  /** True once the address has signed in and an account exists. */
  signedIn: z.boolean(),
  /** State of the account behind the address; null until the first sign-in. */
  state: AccountStateSchema.nullable(),
});

export const IncidentSchema = z.object({
  id: IdSchema,
  state: IncidentStateSchema,
  startsAt: IsoDateTimeSchema,
  endsAt: IsoDateTimeSchema.nullable(),
  scope: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]),
  reason: z.string().min(1),
});

export const UserFeatureFlagSchema = z.object({
  userId: IdSchema,
  flag: FeatureFlagSchema,
  enabled: z.boolean(),
});

export const AuditLogEntrySchema = z.object({
  id: IdSchema,
  actorId: IdSchema,
  action: z.string().min(1),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  at: IsoDateTimeSchema,
});
