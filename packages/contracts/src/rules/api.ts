import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, NonNegativeVndSchema, okOrError } from "../common";
import { EvidenceKindSchema, FaultStatusSchema, FaultTypeSchema, RuleChangeDirectionSchema } from "./enums";
import {
  AppealSchema,
  CommitmentContractSchema,
  FaultEntrySchema,
  PenaltyLedgerEntrySchema,
  REASON_TEXT_MAX,
} from "./entities";

export const SignContractRequestSchema = z.object({ cycleId: IdSchema });
export const SignContractResponseSchema = okOrError(
  z.object({ contract: CommitmentContractSchema }),
);

/**
 * `GET /contracts/status`: the open cycle's contract. `state` `signed` carries the signed summary
 * the web shows (thresholds, weekly cap and the one stored unlock condition); `unsigned` means the
 * cycle is open and no contract is signed yet. `data` is null when no cycle has opened.
 */
const ContractStatusBaseSchema = z.object({
  cycleId: IdSchema,
  contractRequired: z.boolean(),
  looseningLockedUntil: IsoDateTimeSchema.nullable(),
});
export const ContractStatusSchema = z.discriminatedUnion("state", [
  ContractStatusBaseSchema.extend({
    state: z.literal("signed"),
    contractId: IdSchema,
    signedAt: IsoDateTimeSchema,
    thresholds: CommitmentContractSchema.shape.summary.shape.thresholds,
    weeklyCapVnd: NonNegativeVndSchema,
    penaltySavingsUnlock: CommitmentContractSchema.shape.summary.shape.penaltySavingsUnlock,
  }),
  ContractStatusBaseSchema.extend({ state: z.literal("unsigned"), contractId: z.null() }),
]);
export type ContractStatus = z.infer<typeof ContractStatusSchema>;
export const ContractStatusResponseSchema = okOrError(ContractStatusSchema.nullable());

/** `nextCursor` is opaque and null on the last page. */
export const ListFaultsResponseSchema = okOrError(
  z.object({ faults: z.array(FaultEntrySchema), nextCursor: z.string().nullable().optional() }),
);
/** Query of `GET /faults`: both filters are optional; `week` is the week's first local day. */
export const ListFaultsQuerySchema = z.object({
  status: FaultStatusSchema.optional(),
  week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  limit: z.coerce.number().int().positive().optional(),
  cursor: z.string().min(1).optional(),
});

/**
 * `POST /faults/:id/answer`: the typed reason and the chosen kind of evidence, with the files
 * as base64. A file needs a kind; a kind with no file is refused by the route (`rules.evidence_missing`); the kind must be one the
 * fault type accepts, and the code checks it again against what the file shows.
 */
export const AnswerFaultFileSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1),
});
export const AnswerFaultRequestSchema = z
  .object({
    reasonText: z.string().max(REASON_TEXT_MAX),
    evidenceKind: EvidenceKindSchema.nullable(),
    files: z.array(AnswerFaultFileSchema),
  })
  .refine((b) => b.files.length === 0 || b.evidenceKind !== null, {
    message: "a file needs an evidenceKind",
  });
export type AnswerFaultRequest = z.infer<typeof AnswerFaultRequestSchema>;

/** Refusals of the answer route; the text is in the locale files of the service. */
export const AnswerFaultErrorCodeSchema = z.enum([
  "rules.reason_required",
  "rules.fault_final",
  "rules.fault_not_found",
  "rules.evidence_missing",
  "rules.evidence_kind_not_accepted",
  "rules.evidence_bad_format",
  "rules.evidence_too_large",
  "rules.evidence_no_datetime",
  /** The `evidence` consent is missing or for an older text; no file was sent to a provider. */
  "rules.evidence_consent_required",
  /** The daily AI token cap stopped the reading; no file was sent. */
  "rules.evidence_token_cap",
  /** The user has no key that can read files: none, refused, or without a suitable model. */
  "rules.evidence_no_key",
  /** The reading failed for a reason unrelated to the file; the same files may be sent again. */
  "rules.evidence_reading_failed",
  "rules.evidence_storage_unavailable",
  /** Reading did not finish in time; nothing was stored and the same files may be sent again. */
  "rules.evidence_read_timeout",
  /** More files than one answer may carry; nothing was read or stored. */
  "rules.evidence_too_many_files",
]);
export const AnswerFaultResponseSchema = okOrError(z.object({ fault: FaultEntrySchema }));

/**
 * `GET /faults/summary`: figures over every fault of the user (not one page) plus the running
 * week. Only `final` faults that count are in `weekCountedPoints`; an `under_review` fault is
 * counted in `weekUnderReviewCount` and never in the points. The web never adds points itself.
 */
export const FaultSummarySchema = z.object({
  /** Count per status over every fault; every status is present, with 0 when empty. */
  counts: z.object({
    pending_reason: z.number().int().nonnegative(),
    recorded: z.number().int().nonnegative(),
    under_review: z.number().int().nonnegative(),
    final: z.number().int().nonnegative(),
  }),
  total: z.number().int().nonnegative(),
  /** First local day of the running week, `YYYY-MM-DD`. */
  weekFirstDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** The server's local day in the user's time zone, `YYYY-MM-DD`; follows the simulated clock. */
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  weekCountedPoints: z.number().int().nonnegative(),
  weekUnderReviewCount: z.number().int().nonnegative(),
  /** Highest penalty threshold reached by the counted points; null below the first one. */
  tierReached: z
    .object({ points: z.number().int().nonnegative(), amountVnd: z.number().int().nonnegative() })
    .nullable(),
  /** Points of the highest penalty threshold (the top of the scale); 0 when none is set. */
  scaleMax: z.number().int().nonnegative(),
  /** Whole clean weeks in the running streak before this week. */
  cleanWeekStreak: z.number().int().nonnegative(),
  /** Honest reasons still free this week, per fault type (`reason.quota_per_week`). */
  reasonQuotaLeft: z.partialRecord(FaultTypeSchema, z.number().int().nonnegative()),
});
export type FaultSummary = z.infer<typeof FaultSummarySchema>;
export const FaultSummaryResponseSchema = okOrError(FaultSummarySchema);

/**
 * `GET /faults/evidence-catalogue`: one row per fault type that takes evidence, plus a row for an
 * abandoned committed habit. The matching rule is a locale key, never text. The accepted kinds
 * come from the same table the review uses, so the catalogue cannot drift from the rules.
 */
export const EvidenceCatalogueKeySchema = z.enum([
  "late_start",
  "no_face",
  "camera_off",
  "tab_away",
  "wake_late",
  "bedtime_missed",
  "abandoned_habit",
]);
export const EvidenceCatalogueRowSchema = z.object({
  key: EvidenceCatalogueKeySchema,
  faultType: FaultTypeSchema,
  kinds: z.array(EvidenceKindSchema).min(1),
  /** Locale key of the matching rule, `rules.evidence_rule.<key>`. */
  ruleKey: z.string().min(1),
});
export type EvidenceCatalogueRow = z.infer<typeof EvidenceCatalogueRowSchema>;
export const EvidenceCatalogueResponseSchema = okOrError(
  z.object({ rows: z.array(EvidenceCatalogueRowSchema) }),
);

export const ListPenaltiesResponseSchema = okOrError(
  z.object({ penalties: z.array(PenaltyLedgerEntrySchema), suspendedTotalVnd: z.number().int() }),
);

/** Deprecated with `AppealSchema`: kept only for the ai and web callers that still exist. */
export const OpenAppealRequestSchema = AppealSchema.pick({
  subjectKind: true,
  subjectId: true,
  reasonText: true,
});
export const OpenAppealResponseSchema = okOrError(z.object({ appeal: AppealSchema }));

export const ClassifyRuleChangeRequestSchema = z.object({
  key: z.string().min(1),
  oldValue: z.unknown().optional(),
  newValue: z.unknown().optional(),
});
export const ClassifyRuleChangeResponseSchema = okOrError(
  z.object({
    direction: RuleChangeDirectionSchema,
    effectiveFrom: IsoDateTimeSchema,
  }),
);

export const StartTrialRequestSchema = z.object({
  weeks: z.number().int().positive().optional(),
  installmentsK: z.number().int().positive().optional(),
});

/**
 * `GET /rewards`: the clean streak and the unlocked rewards. `streakDays` is whole clean weeks
 * times seven plus the clean days of the running week and is display only; the bonus money counts
 * `wholeWeeks` only. `categoryId` null means the penalty savings fund.
 */
export const RewardUnlockedItemSchema = z.object({
  weekId: z.string().min(1),
  unlockedAt: IsoDateTimeSchema,
  streakDays: z.number().int().nonnegative(),
  amountVnd: NonNegativeVndSchema,
  categoryId: IdSchema.nullable(),
});
export type RewardUnlockedItem = z.infer<typeof RewardUnlockedItemSchema>;
export const RewardProgressSchema = z.object({
  streakDays: z.number().int().nonnegative(),
  wholeWeeks: z.number().int().nonnegative(),
  runningWeekCleanDays: z.number().int().nonnegative(),
  runningWeekFirstDay: IsoDateSchema,
  nextUnlockDays: z.number().int().positive(),
  amountVnd: NonNegativeVndSchema,
  categoryId: IdSchema.nullable(),
  unlocked: z.array(RewardUnlockedItemSchema),
});
export type RewardProgress = z.infer<typeof RewardProgressSchema>;
export const RewardsResponseSchema = okOrError(RewardProgressSchema);

/**
 * `GET /penalties/preview?points=&cycle=current|next`: what a week with `points` fault points would
 * cost under the rule terms of that cycle, with no carried debt. `tierPoints` and
 * `firstCategoryId` are null when no tier is reached; `firstCategoryId` is also null when nothing
 * is paid or the cycle has no category to deduct from. Nothing is recorded.
 */
export const PenaltyPreviewSchema = z.object({
  tierPoints: z.number().int().positive().nullable(),
  /** Amount of the tier reached, before the weekly cap. */
  penaltyVnd: NonNegativeVndSchema,
  /** What is paid under the weekly cap. */
  paidVnd: NonNegativeVndSchema,
  /** The excess over the cap, carried to the next week. */
  carriedVnd: NonNegativeVndSchema,
  firstCategoryId: IdSchema.nullable(),
});
export type PenaltyPreview = z.infer<typeof PenaltyPreviewSchema>;
export const PenaltyPreviewResponseSchema = okOrError(PenaltyPreviewSchema);

/**
 * `GET /penalties/weeks`: one row per closed week with a final result, newest week first, and the
 * paid total for the penalty savings fund tile. A week with no penalty has `status` `none`.
 * `tierPoints` is the points of the highest tier reached (null below the first tier);
 * `waivedCount` counts the final faults of the week that carry no points toward it.
 */
export const WeeklyPenaltyStatusSchema = z.enum(["none", "suspended", "due", "paid"]);
export const WeeklyPenaltyRowSchema = z.object({
  weekId: z.string().min(1),
  firstDay: IsoDateSchema,
  points: z.number().int().nonnegative(),
  tierPoints: z.number().int().positive().nullable(),
  waivedCount: z.number().int().nonnegative(),
  issuedVnd: NonNegativeVndSchema,
  status: WeeklyPenaltyStatusSchema,
  penaltyId: IdSchema.nullable(),
  transferCode: z.string().min(1).nullable(),
  dueDate: IsoDateTimeSchema.nullable(),
  deductions: z.array(
    z.object({
      categoryId: IdSchema,
      /** The category name, null when budget no longer knows the category (ADR 0112). */
      categoryName: z.string().min(1).nullable(),
      amountVnd: NonNegativeVndSchema,
    }),
  ),
  paidAt: IsoDateTimeSchema.nullable(),
  matchedReceiptId: IdSchema.nullable(),
});
export type WeeklyPenaltyRow = z.infer<typeof WeeklyPenaltyRowSchema>;
export const WeeklyPenaltiesSchema = z.object({
  weeks: z.array(WeeklyPenaltyRowSchema),
  paidTotalVnd: NonNegativeVndSchema,
});
export type WeeklyPenalties = z.infer<typeof WeeklyPenaltiesSchema>;
export const WeeklyPenaltiesResponseSchema = okOrError(WeeklyPenaltiesSchema);
