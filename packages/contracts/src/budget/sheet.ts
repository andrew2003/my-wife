import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, NonNegativeVndSchema, okOrError } from "../common";
import { CellValueSchema } from "../sync/api";
import { CellRejectReasonSchema } from "../sync/enums";
import { CycleStateSchema } from "./enums";

/** How the cycle total is spread over the weeks (setting `budget.week_split`, ADR 0027). */
export const WeekSplitModeSchema = z.enum(["even", "manual"]);
export type WeekSplitMode = z.infer<typeof WeekSplitModeSchema>;

/** The cycle section of `GET /budget/sheet` (ADR 0099). */
export const BudgetSheetCycleSchema = z.object({
  id: IdSchema,
  state: CycleStateSchema,
  firstDay: IsoDateSchema,
  lastDay: IsoDateSchema,
  weeks: z.number().int().positive(),
  /** 1-based index of the running week; null when the cycle is not running. */
  weekIndex: z.number().int().positive().nullable(),
  totalVnd: NonNegativeVndSchema,
  weekSplit: WeekSplitModeSchema,
  /** One limit per week; empty while no plan exists. */
  weekLimitsVnd: z.array(NonNegativeVndSchema),
  /** When this cycle was signed; absent while it is unsigned (ADR 0129). */
  signedAt: IsoDateTimeSchema.optional(),
});
export type BudgetSheetCycle = z.infer<typeof BudgetSheetCycleSchema>;

/**
 * A row of the categories tab. Cells: `name`, `shortCode`, `priority`, `kind`, `cycleLimitVnd`,
 * `bankAccountId`, `account` (the account name), each with its own `editable` flag.
 */
export const BudgetSheetCategoryRowSchema = z.object({
  entityId: IdSchema,
  cells: z.array(
    z.object({ field: z.string().min(1), value: CellValueSchema, editable: z.boolean() }),
  ),
});
export type BudgetSheetCategoryRow = z.infer<typeof BudgetSheetCategoryRowSchema>;

/** `GET /budget/sheet`: the cycle section, the categories tab and the fixed-costs note. */
export const BudgetSheetResponseSchema = okOrError(
  z.object({
    cycle: BudgetSheetCycleSchema,
    readOnly: z.boolean(),
    fixedCostsNote: z.string().nullable(),
    tabs: z.object({ categories: z.array(BudgetSheetCategoryRowSchema) }),
  }),
);
export type BudgetSheetResponse = z.infer<typeof BudgetSheetResponseSchema>;

/** Cycle writes of B-26. The web never computes a cap; the response says what was stored. */
export const CycleWriteRequestSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("totalVnd"), value: NonNegativeVndSchema }),
  z.object({ field: z.literal("weekSplit"), value: WeekSplitModeSchema }),
  z.object({
    field: z.literal("weekLimitVnd"),
    weekIndex: z.number().int().positive(),
    value: NonNegativeVndSchema,
  }),
  /** Moves what is left of the total to the given week. */
  z.object({ field: z.literal("moveRest"), weekIndex: z.number().int().positive() }),
]);
export type CycleWriteRequest = z.infer<typeof CycleWriteRequestSchema>;

/** `stored` is the value kept; `capped` is true when a cap made it differ from `requested`. */
export const CycleWriteResponseSchema = okOrError(
  z.object({
    stored: z.union([NonNegativeVndSchema, WeekSplitModeSchema]),
    capped: z.boolean(),
    requested: z.union([NonNegativeVndSchema, WeekSplitModeSchema]).nullable(),
    cycle: BudgetSheetCycleSchema,
  }),
);
export type CycleWriteResponse = z.infer<typeof CycleWriteResponseSchema>;

/** Category writes of B-27. */
export const CategoryWriteRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set"),
    entityId: IdSchema,
    field: z.string().min(1),
    value: CellValueSchema,
  }),
  z.object({ action: z.literal("add") }),
  z.object({ action: z.literal("delete"), entityId: IdSchema }),
  /** Splits what is left of the total evenly over the categories. */
  z.object({ action: z.literal("spreadRemaining") }),
]);
export type CategoryWriteRequest = z.infer<typeof CategoryWriteRequestSchema>;

export const CategoryWriteResponseSchema = okOrError(
  z.object({
    stored: CellValueSchema,
    capped: z.boolean(),
    requested: CellValueSchema,
    rows: z.array(BudgetSheetCategoryRowSchema),
  }),
);
export type CategoryWriteResponse = z.infer<typeof CategoryWriteResponseSchema>;

/** `GET /budget/plan/checks` (B-79). Every problem links to a sheet tab. */
export const PlanProblemSchema = z.object({
  code: z.string().min(1),
  messageKey: z.string().regex(/^budget\.plan_check\./),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  link: z.object({
    tab: z.enum(["cycle", "categories", "accounts", "rules"]),
    entityId: IdSchema.nullable(),
    field: z.string().min(1),
  }),
});
export const PlanChecksResponseSchema = okOrError(
  z.object({ ok: z.boolean(), problems: z.array(PlanProblemSchema) }),
);
export type PlanChecksResponse = z.infer<typeof PlanChecksResponseSchema>;

/**
 * `POST /budget/sheet/cells`: a superset of `CellEditResponseSchema` (same `status`, `reason` and
 * `offer`). `stored`, `capped` and `requested` are present on an applied edit that a cap changed
 * or checked, so the gold note can say what was kept (ADR 0099).
 */
export const BudgetSheetCellEditResponseSchema = okOrError(
  z.object({
    status: z.enum(["applied", "rejected"]),
    reason: CellRejectReasonSchema.optional(),
    offer: z.enum(["next_cycle"]).optional(),
    stored: CellValueSchema.optional(),
    capped: z.boolean().optional(),
    requested: CellValueSchema.optional(),
  }),
);
export type BudgetSheetCellEditResponse = z.infer<typeof BudgetSheetCellEditResponseSchema>;
