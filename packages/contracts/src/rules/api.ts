import { z } from "zod";
import { IdSchema, IsoDateTimeSchema, okOrError } from "../common";
import { FaultStatusSchema, FaultTypeSchema, RuleChangeDirectionSchema } from "./enums";
import {
  AppealSchema,
  CommitmentContractSchema,
  FaultEntrySchema,
  PenaltyLedgerEntrySchema,
} from "./entities";

export const SignContractRequestSchema = z.object({ cycleId: IdSchema });
export const SignContractResponseSchema = okOrError(
  z.object({ contract: CommitmentContractSchema }),
);

export const ListFaultsResponseSchema = okOrError(z.object({ faults: z.array(FaultEntrySchema) }));
/** Query of `GET /faults`: both filters are optional; `week` is the week's first local day. */
export const ListFaultsQuerySchema = z.object({
  status: FaultStatusSchema.optional(),
  week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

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
  reasonQuotaLeft: z.record(FaultTypeSchema, z.number().int().nonnegative()),
});
export type FaultSummary = z.infer<typeof FaultSummarySchema>;
export const FaultSummaryResponseSchema = okOrError(FaultSummarySchema);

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
  oldValue: z.unknown(),
  newValue: z.unknown(),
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
