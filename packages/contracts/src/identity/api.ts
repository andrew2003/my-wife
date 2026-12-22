import { z } from "zod";
import {
  ApiErrorSchema,
  ConsentKindSchema,
  IdSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  LocaleSchema,
  NonNegativeVndSchema,
  okOrError,
} from "../common";
import { SaveLlmKeyRequestSchema } from "../ai/api";
import { SettingKeySchema } from "../settings/registry";
import { PenaltyThresholdSchema } from "../rules/entities";
import { RuleChangeDirectionSchema } from "../rules/enums";
import {
  AuditLogEntrySchema,
  ConsentRecordSchema,
  IncidentSchema,
  AllowlistEntrySchema,
  LlmKeyTestSchema,
  LlmKeyViewSchema,
  UserFeatureFlagSchema,
  UserSchema,
} from "./entities";
import {
  AccountStateSchema,
  FeatureFlagSchema,
  OnboardingStepSchema,
  SetupItemStatusSchema,
} from "./enums";

export const SessionResponseSchema = okOrError(
  z.object({ user: UserSchema, expiresAt: IsoDateTimeSchema }),
);

export const GetSettingsResponseSchema = okOrError(
  z.object({ values: z.partialRecord(SettingKeySchema, z.unknown()) }),
);
export const UpdateSettingRequestSchema = z.object({ key: SettingKeySchema, value: z.unknown().optional() });
export const UpdateSettingResponseSchema = okOrError(
  z.object({
    key: SettingKeySchema,
    direction: RuleChangeDirectionSchema,
    /** Tightening is effective now; loosening is locked until this instant. */
    effectiveFrom: IsoDateTimeSchema,
  }),
);

export const ConsentRequestSchema = z.object({
  kind: ConsentKindSchema,
  textVersion: z.number().int().positive(),
});
/** `POST /consents` (ADR 0071): the stored consent, or `identity.consent_text_outdated` and other refusals. */
export const ConsentGrantResponseSchema = okOrError(z.object({ consent: ConsentRecordSchema }));
/**
 * `DELETE /consents/:kind` (ADR 0139): `revoked` is false when there was nothing to revoke. A
 * consent that must stay is refused with `identity.consent_required`.
 */
export const ConsentRevokeResponseSchema = okOrError(
  z.object({ kind: ConsentKindSchema, revoked: z.boolean() }),
);
export const ConsentListResponseSchema = okOrError(z.object({ consents: z.array(ConsentRecordSchema) }));

export const SaveKeyRequestSchema = SaveLlmKeyRequestSchema;
export const SaveKeyResponseSchema = okOrError(z.object({ key: LlmKeyViewSchema, models: z.array(z.string().min(1)).default([]) }));
export const ListKeysResponseSchema = okOrError(
  z.object({ keys: z.array(LlmKeyViewSchema), nextCursor: z.string().min(1).nullable().default(null) }),
);

/** The stored model list and when the provider gave it; `fetchedAt` is null before any list. */
const modelListShape = {
  models: z.array(z.string().min(1)),
  fetchedAt: IsoDateTimeSchema.nullable(),
};
/** `POST /keys/test` (ADR 0135): tests the stored primary key and refreshes the list. */
export const TestKeyResponseSchema = okOrError(
  z.object({ key: LlmKeyViewSchema, ...modelListShape }),
);
/** `GET /models` (ADR 0135): what is stored; no provider is called. */
export const ListModelsResponseSchema = okOrError(
  z.object({ ...modelListShape, lastTest: LlmKeyTestSchema.nullable() }),
);

export const CompleteOnboardingStepRequestSchema = z.object({
  step: OnboardingStepSchema,
  skipped: z.boolean().default(false),
});
export const CompleteOnboardingStepResponseSchema = okOrError(
  z.object({ step: OnboardingStepSchema, skipped: z.boolean() }),
);

/** `PUT /profile/locale` (ADR 0064). */
export const UpdateLocaleRequestSchema = z.object({ locale: LocaleSchema });
export const UpdateLocaleResponseSchema = okOrError(z.object({ locale: LocaleSchema }));

/**
 * `POST /onboarding/setup-answers`: answers keyed by setting key, at least one. Identity decides
 * which keys setup accepts and validates each value against the registry.
 */
export const SetupAnswersRequestSchema = z.object({
  answers: z
    .partialRecord(SettingKeySchema, z.unknown())
    .refine((answers) => Object.keys(answers).length > 0, { message: "no answers" }),
});
export const SetupAnswersResponseSchema = okOrError(
  z.object({ changedKeys: z.array(SettingKeySchema) }),
);

export const SetupItemSchema = z.object({
  step: OnboardingStepSchema,
  status: SetupItemStatusSchema,
  /** True when the status came from a real check, false when it reflects the recorded step. */
  checked: z.boolean(),
  required: z.boolean(),
});
/** `GET /onboarding/progress`. An active account has no resume step and nothing missing. */
export const SetupProgressResponseSchema = okOrError(
  z.object({
    state: AccountStateSchema,
    items: z.array(SetupItemSchema),
    resumeStep: OnboardingStepSchema.nullable(),
    missing: z.array(OnboardingStepSchema),
  }),
);
/**
 * `POST /onboarding/finish` (ADR 0077). The refusal `identity.setup_incomplete` names the required
 * items that are still open; the other refusals carry no list.
 */
export const FinishSetupResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.object({ state: z.literal("active") }) }),
  z.object({
    ok: z.literal(false),
    error: ApiErrorSchema.extend({ missing: z.array(OnboardingStepSchema).min(1).optional() }).refine(
      (error) => error.code !== "identity.setup_incomplete" || error.missing !== undefined,
      { message: "identity.setup_incomplete names the missing items", path: ["missing"] },
    ),
  }),
]);
export const RequestDeletionResponseSchema = okOrError(
  z.object({ state: z.enum(["closing", "closed"]), exportOffered: z.boolean() }),
);
export const ExportResponseSchema = okOrError(
  z.object({ downloadUrl: z.string().url(), expiresAt: IsoDateTimeSchema }),
);

/** Admin API: gateway returns 403 for a non-admin session. */
export const AddAllowlistEntryRequestSchema = z.object({ email: z.string().email() });
export const AddAllowlistEntryResponseSchema = okOrError(z.object({ entry: AllowlistEntrySchema }));
export const ListAllowlistResponseSchema = okOrError(
  z.object({ entries: z.array(AllowlistEntrySchema) }),
);
export const RemoveAllowlistEntryResponseSchema = okOrError(
  z.object({ entry: AllowlistEntrySchema.pick({ email: true }) }),
);
export const DeclareIncidentRequestSchema = IncidentSchema.pick({
  startsAt: true,
  endsAt: true,
  scope: true,
  reason: true,
});
export const DeclareIncidentResponseSchema = okOrError(z.object({ incident: IncidentSchema }));
export const SetFeatureFlagRequestSchema = z.object({
  userId: IdSchema,
  flag: FeatureFlagSchema,
  enabled: z.boolean(),
});
export const SetFeatureFlagResponseSchema = okOrError(z.object({ flag: UserFeatureFlagSchema }));
export const SenderMapEntryRequestSchema = z.object({
  senderKey: z.string().min(1),
  senderAddress: z.string().min(1),
  dkimDomain: z.string().min(1),
});
export const AuditQueryResponseSchema = okOrError(z.object({ entries: z.array(AuditLogEntrySchema) }));

// Google sign-in (ADR 0044). The web reads the error code from `/login?error=<code>`.
export const SignInErrorCodeSchema = z.enum([
  "identity.not_allowed",
  "identity.account_unavailable",
  "identity.sign_in_cancelled",
  "identity.sign_in_failed",
]);
export type SignInErrorCode = z.infer<typeof SignInErrorCodeSchema>;

// Query of `GET /api/auth/google/callback`. Google sends `code` on success and
// `error` when the user cancels; `state` is always present.
export const GoogleCallbackQuerySchema = z
  .object({
    code: z.string().min(1).optional(),
    state: z.string().min(1),
    error: z.string().min(1).optional(),
  })
  .refine((q) => q.code !== undefined || q.error !== undefined, {
    message: "code or error is required",
  });
export type GoogleCallbackQuery = z.infer<typeof GoogleCallbackQuerySchema>;

/** The cycle whose rule terms are read: the current one or the drafted next one. */
export const RuleTermsCycleSchema = z.enum(["current", "next"]);
export type RuleTermsCycle = z.infer<typeof RuleTermsCycleSchema>;

/** A date or a goal; the `end_of_first_cycle_after_trial` default is always resolved. */
export const RuleTermsUnlockSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("maturity_date"), date: IsoDateSchema }),
  z.object({ kind: z.literal("goal"), amountVnd: z.number().int().positive() }),
]);
export type RuleTermsUnlock = z.infer<typeof RuleTermsUnlockSchema>;

export const RuleTermsSchema = z.object({
  tiers: z.array(PenaltyThresholdSchema),
  weeklyCapVnd: NonNegativeVndSchema,
  withdrawalExtraPercent: z.number().int().min(0).max(100),
  cleanStreakDays: z.number().int().positive(),
  rewardAmountVnd: NonNegativeVndSchema,
  /** `want` category ids of the cycle read, in the order penalties are deducted from them. */
  deductionOrder: z.array(IdSchema),
  /** Null only when no unlock date can be resolved. */
  unlock: RuleTermsUnlockSchema.nullable(),
});
export type RuleTerms = z.infer<typeof RuleTermsSchema>;

/**
 * `GET /settings/rule-terms?cycle=current|next`: the signed values of a signed cycle, otherwise the
 * values its signature would store. `cycleId` is null when no cycle exists yet.
 */
export const RuleTermsViewSchema = z.object({
  cycle: RuleTermsCycleSchema,
  cycleId: IdSchema.nullable(),
  signed: z.boolean(),
  terms: RuleTermsSchema,
});
export type RuleTermsView = z.infer<typeof RuleTermsViewSchema>;
export const RuleTermsResponseSchema = okOrError(RuleTermsViewSchema);

/**
 * `PUT /settings/rule-terms`: writes one term of the drafted next cycle. The running cycle does
 * not change. Answers the next cycle's terms.
 */
export const UpdateRuleTermRequestSchema = z.discriminatedUnion("term", [
  z.object({ term: z.literal("tiers"), value: z.array(PenaltyThresholdSchema) }),
  z.object({ term: z.literal("weeklyCapVnd"), value: NonNegativeVndSchema }),
  z.object({ term: z.literal("withdrawalExtraPercent"), value: z.number().int().min(0).max(100) }),
  z.object({ term: z.literal("cleanStreakDays"), value: z.number().int().positive() }),
  z.object({ term: z.literal("rewardAmountVnd"), value: NonNegativeVndSchema }),
  z.object({ term: z.literal("deductionOrder"), value: z.array(IdSchema) }),
  z.object({ term: z.literal("unlock"), value: RuleTermsUnlockSchema }),
]);
export type UpdateRuleTermRequest = z.infer<typeof UpdateRuleTermRequestSchema>;
export type RuleTermName = UpdateRuleTermRequest["term"];
