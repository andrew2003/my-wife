import { z } from "zod";
import {
  IdSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  NonNegativeVndSchema,
  PrioritySchema,
  VndAmountSchema,
  okOrError,
} from "../common";
import {
  BankAccountSchema,
  PublicBankAccountSchema,
  BudgetCategorySchema,
  BudgetCycleSchema,
  DebtSchema,
  PlannedItemSchema,
  TransactionSchema,
  WeeklyLimitSchema,
} from "./entities";
import { CellValueSchema } from "../sync/api";
import {
  AnomalyKindSchema,
  DirectionSchema,
  BankAccountKindSchema,
  CycleStateSchema,
  LearnScopeSchema,
  SurplusTargetSchema,
} from "./enums";

export const CreateCycleDraftRequestSchema = z.object({
  weeks: z.number().int().positive().optional(),
  firstDay: IsoDateSchema.optional(),
});
export const CreateCycleDraftResponseSchema = okOrError(
  z.object({
    cycle: BudgetCycleSchema,
    incomePoolTotalVnd: NonNegativeVndSchema,
    suggestedBudgetVnd: NonNegativeVndSchema,
  }),
);

/** `POST /budget/cycles/next-draft`: the draft of the next cycle, new or already stored. */
export const NextCycleDraftResponseSchema = okOrError(z.object({ cycle: BudgetCycleSchema }));
export type NextCycleDraftResponse = z.infer<typeof NextCycleDraftResponseSchema>;

export const UpsertCategoryRequestSchema = BudgetCategorySchema.omit({ id: true }).extend({
  id: IdSchema.optional(),
});
export const UpsertCategoryResponseSchema = okOrError(
  z.object({ category: BudgetCategorySchema, effectiveFrom: IsoDateTimeSchema.nullable() }),
);

export const ApprovePlanRequestSchema = z.object({
  cycleId: IdSchema,
  commitmentId: IdSchema,
});
export const TransferInstructionSchema = z.object({
  bankAccountId: IdSchema,
  requiredVnd: NonNegativeVndSchema,
  memo: z.string().min(1),
});
export const ApprovePlanResponseSchema = okOrError(
  z.object({ cycle: BudgetCycleSchema, transfers: z.array(TransferInstructionSchema) }),
);

export const GetWeeklyPlanResponseSchema = okOrError(
  z.object({
    cycleId: IdSchema,
    weekIndex: z.number().int().positive(),
    limits: z.array(WeeklyLimitSchema),
    items: z.array(PlannedItemSchema),
  }),
);

export const AnswerCategoryQuestionRequestSchema = z.object({
  transactionId: IdSchema,
  answer: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("category"), categoryId: IdSchema, scope: LearnScopeSchema }),
    z.object({ kind: z.literal("internal_transfer") }),
    z.object({ kind: z.literal("income") }),
    z.object({ kind: z.literal("refund"), originalTransactionId: IdSchema }),
    z.object({ kind: z.literal("not_mine") }),
  ]),
});
export const AnswerCategoryQuestionResponseSchema = okOrError(
  z.object({ transaction: TransactionSchema }),
);

export const RecordCashExpenseRequestSchema = z.object({
  amountVnd: z.number().int().positive(),
  categoryId: IdSchema.optional(),
  note: z.string().optional(),
  occurredAt: IsoDateTimeSchema.optional(),
});
export const RecordCashExpenseResponseSchema = okOrError(
  z.object({ transaction: TransactionSchema }),
);

export const ClaimExceptionRequestSchema = z.object({
  cycleId: IdSchema,
  weekIndex: z.number().int().positive(),
  categoryId: IdSchema,
});

export const BudgetStatusResponseSchema = okOrError(
  z.object({
    cycleId: IdSchema,
    weekIndex: z.number().int().positive(),
    categories: z.array(
      z.object({
        categoryId: IdSchema,
        priority: PrioritySchema,
        weeklyLimitVnd: NonNegativeVndSchema,
        spentVnd: VndAmountSchema,
        remainingVnd: VndAmountSchema,
      }),
    ),
  }),
);

export const SubmitBalanceSnapshotRequestSchema = z.object({
  bankAccountId: IdSchema,
  balanceVnd: VndAmountSchema,
  takenAt: IsoDateTimeSchema,
});

export const CreateDebtRequestSchema = DebtSchema.pick({
  kind: true,
  person: true,
  amountVnd: true,
  dueAt: true,
  fundingCategoryId: true,
});

/** `POST /budget/debts`, `.../:id/write-off` and `.../:id/paid`: the debt after the call (ADR 0072). */
export const DebtResponseSchema = okOrError(DebtSchema);
export type DebtResponse = z.infer<typeof DebtResponseSchema>;

export const SurplusAllocationSchema = z.object({
  cycleId: IdSchema,
  totalVnd: NonNegativeVndSchema,
  savingsVnd: NonNegativeVndSchema,
  futurePurchasesVnd: NonNegativeVndSchema,
  remainderVnd: NonNegativeVndSchema,
  remainderTarget: SurplusTargetSchema,
});
export type SurplusAllocation = z.infer<typeof SurplusAllocationSchema>;

/** One row of the funding list: what to transfer to one bank account for the cycle (ADR 0126). */
export const FundingAccountSchema = z.object({
  bankAccountId: IdSchema,
  name: z.string().min(1),
  code: z.string().min(1),
  requiredVnd: NonNegativeVndSchema,
  /** The funding code budget issues for the account in this cycle. */
  memo: z.string().min(1),
  /** True once verified receipts cover `requiredVnd`; always false for the next cycle. */
  funded: z.boolean(),
  /** VietQR payload; absent for the next cycle, a zero amount or an unknown destination. */
  qrPayload: z.string().min(1).optional(),
});
export type FundingAccount = z.infer<typeof FundingAccountSchema>;

/** `GET /budget/funding?cycle=current|next` (ADR 0126). */
export const BudgetFundingResponseSchema = okOrError(
  z.object({ cycle: BudgetCycleSchema, accounts: z.array(FundingAccountSchema) }),
);
export type BudgetFundingResponse = z.infer<typeof BudgetFundingResponseSchema>;

/** `details` of `budget.account_unconfirmed`: the accounts without confirmed mail (ADR 0130). */
export const AccountUnconfirmedDetailsSchema = z.object({ accountIds: z.array(IdSchema) });
export type AccountUnconfirmedDetails = z.infer<typeof AccountUnconfirmedDetailsSchema>;

/** A bank account as the `/budget/accounts` routes answer it (ADR 0089). */
export const BankAccountViewSchema = PublicBankAccountSchema.extend({
  /** Funding code of the draft cycle for this account; absent without a draft cycle. */
  fundingCode: z.string().min(1).optional(),
});
export type BankAccountView = z.infer<typeof BankAccountViewSchema>;

export const BankAccountListResponseSchema = okOrError(
  z.object({ accounts: z.array(BankAccountViewSchema) }),
);

const requiredText = (max: number) => z.string().trim().min(1).max(max);

/** `POST /budget/accounts` (ADR 0076). */
export const CreateBankAccountRequestSchema = z.object({
  kind: BankAccountKindSchema,
  /** The nickname the user gives the account. */
  name: requiredText(100),
  /** Checked against `ACCOUNT_CODE_PATTERN` and the taken codes by the service. */
  code: requiredText(20),
  bankBin: BankAccountSchema.shape.bankBin,
  /** The full number. Six digits or more, so the masked view never shows all of it. */
  accountNumber: z.string().trim().regex(/^\d{6,19}$/),
  holderName: requiredText(100),
  mailSender: requiredText(254),
  mailSubjectKeyword: requiredText(200),
});
export type CreateBankAccountRequest = z.infer<typeof CreateBankAccountRequestSchema>;

/** `PUT /budget/accounts/:id`: every field again; without a number the stored one is kept. */
export const UpdateBankAccountRequestSchema = CreateBankAccountRequestSchema.partial({
  accountNumber: true,
});
export type UpdateBankAccountRequest = z.infer<typeof UpdateBankAccountRequestSchema>;

export const BankAccountResponseSchema = okOrError(z.object({ account: BankAccountViewSchema }));
export type BankAccountResponse = z.infer<typeof BankAccountResponseSchema>;
export const DeleteBankAccountResponseSchema = okOrError(z.object({ accountId: IdSchema }));
export const DebtListResponseSchema = okOrError(z.object({ debts: z.array(DebtSchema) }));

/** One category with the limit of the current week (ADR 0012); follows `BudgetStatusResponse`. */
export const CategoryStatusSchema = z.object({
  category: BudgetCategorySchema,
  weeklyLimitVnd: NonNegativeVndSchema,
  spentVnd: VndAmountSchema,
  remainingVnd: VndAmountSchema,
});
export type CategoryStatus = z.infer<typeof CategoryStatusSchema>;

/** A category row of the overview: the current week plus the whole cycle (ADR 0061). */
export const OverviewCategorySchema = CategoryStatusSchema.extend({
  /** Spending of the category in the whole cycle, net of refunds. */
  cycleSpentVnd: NonNegativeVndSchema,
  /** Cycle amount of the category minus `cycleSpentVnd`; negative when overspent. */
  cycleRemainingVnd: VndAmountSchema,
});
export type OverviewCategory = z.infer<typeof OverviewCategorySchema>;

/**
 * `GET /budget/cycles/:cycleId` (ADR 0090): one cycle of the user, the one in force or an earlier
 * closed one, with its categories and what is left of each over the whole cycle. Internal read
 * for `rules`, which issues the penalty of a cycle that is no longer in force. An unknown cycle
 * answers 404 `budget.cycle_not_found`.
 */
export const BudgetCycleReadResponseSchema = okOrError(
  z.object({
    cycle: BudgetCycleSchema,
    categories: z.array(
      z.object({
        category: BudgetCategorySchema,
        cycleSpentVnd: NonNegativeVndSchema,
        /** `category.cycleLimitVnd` minus `cycleSpentVnd`; negative when overspent. */
        cycleRemainingVnd: VndAmountSchema,
      }),
    ),
  }),
);
export type BudgetCycleReadResponse = z.infer<typeof BudgetCycleReadResponseSchema>;

/** An unknown expense as read from its receipt, and what the user can do with it (ADR 0061). */
export const UnknownExpenseSchema = z.object({
  amountVnd: NonNegativeVndSchema,
  occurredAt: IsoDateTimeSchema,
  /** Untrusted text from the bank email; show it, never interpret it. */
  memo: z.string(),
  /** Ids of the entries of `categories` the user can choose from. */
  offeredCategoryIds: z.array(IdSchema),
});
export type UnknownExpense = z.infer<typeof UnknownExpenseSchema>;

/** Why a receipt waits for the user to confirm how it was read (ADR 0107). */
export const ConfirmationReasonSchema = z.enum(["new_layout"]);
export type ConfirmationReason = z.infer<typeof ConfirmationReasonSchema>;

/** The read of a receipt that waits for confirmation; never booked until the user says so. */
export const ReceiptAwaitingConfirmationSchema = z.object({
  receiptId: IdSchema,
  reason: ConfirmationReasonSchema,
  direction: DirectionSchema,
  amountVnd: NonNegativeVndSchema,
  occurredAt: IsoDateTimeSchema,
  /** Untrusted text from the bank email; show it, never interpret it. */
  memo: z.string(),
  /** Short code of the category whose transfer code the memo holds, else null. */
  shortCode: z.string().nullable(),
});
export type ReceiptAwaitingConfirmation = z.infer<typeof ReceiptAwaitingConfirmationSchema>;

/**
 * An outflow the weekly balance check found in the bank balance and not in the ledger (ADR 0109).
 * Integer VND; `suggestedCategoryId` is the one category offered, null when the cycle has none.
 */
export const MissingReceiptSchema = z.object({
  bankAccountId: IdSchema,
  gapVnd: z.number().int().positive(),
  /** The time of the balance that showed the gap. */
  takenAt: IsoDateTimeSchema,
  suggestedCategoryId: IdSchema.nullable(),
});
export type MissingReceipt = z.infer<typeof MissingReceiptSchema>;

/** An open item of the anomaly inbox; the same id, kind and subject as `anomaly.opened`. */
export const AnomalyViewSchema = z.object({
  id: IdSchema,
  kind: AnomalyKindSchema,
  subjectRef: z.string().min(1),
  /** Present on an unknown expense; other kinds have none. */
  expense: UnknownExpenseSchema.optional(),
  /** Present on a receipt waiting for template confirmation (`needs_confirmation`). */
  receipt: ReceiptAwaitingConfirmationSchema.optional(),
  /** Present on a `missing_receipt` row (ADR 0109). */
  missingReceipt: MissingReceiptSchema.optional(),
});
export type AnomalyView = z.infer<typeof AnomalyViewSchema>;

/** `POST /budget/anomalies/:id/category`: the answer to an open unknown expense (ADR 0062). */
export const AnswerUnknownExpenseRequestSchema = z.object({
  /** One of the `offeredCategoryIds` of the anomaly. */
  categoryId: IdSchema,
});
export const AnswerUnknownExpenseResponseSchema = okOrError(
  z.object({ anomalyId: IdSchema, categoryId: IdSchema, transactionId: IdSchema }),
);
export type AnswerUnknownExpenseResponse = z.infer<typeof AnswerUnknownExpenseResponseSchema>;

/**
 * `POST /budget/anomalies/:id/balance-gap`: the answer to a `missing_receipt` row (ADR 0109). The
 * amount booked is the gap budget holds, never a value of the request. `expectedGapVnd` is the
 * amount the user saw listed (ADR 0145): when the gap is larger than that, nothing is booked and
 * the answer is refused with 409 `budget.gap_changed`.
 */
const expectedGapVnd = z.number().int().positive().optional();
export const AnswerBalanceGapRequestSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("category"), categoryId: IdSchema, expectedGapVnd }),
  z.object({ target: z.literal("bank_fee"), expectedGapVnd }),
]);
export const AnswerBalanceGapResponseSchema = okOrError(
  z.object({
    anomalyId: IdSchema,
    categoryId: IdSchema,
    transactionId: IdSchema,
    amountVnd: z.number().int().positive(),
  }),
);
export type AnswerBalanceGapResponse = z.infer<typeof AnswerBalanceGapResponseSchema>;

/** `GET /budget/overview` for the signed-in user (ADR 0012). */
export const BudgetOverviewResponseSchema = okOrError(
  z.object({
    cycle: BudgetCycleSchema,
    weekIndex: z.number().int().positive(),
    /** The amount of the whole cycle (ADR 0057). */
    cycleTotalVnd: NonNegativeVndSchema,
    /** The limit of the current week, after the overspend deductions that apply to it. */
    weekLimitVnd: NonNegativeVndSchema,
    /**
     * Spending of the current week, net of refunds, including open unknown expenses (ADR 0061).
     */
    weekSpentVnd: NonNegativeVndSchema,
    /** The same for the whole cycle. */
    cycleSpentVnd: NonNegativeVndSchema,
    /** `cycleTotalVnd` minus `cycleSpentVnd`; negative when overspent. */
    cycleRemainingVnd: VndAmountSchema,
    /** The same for the current day in the user's time zone. */
    todaySpentVnd: NonNegativeVndSchema,
    /** Money in of the current cycle for today, this week and the cycle (ADR 0063). */
    todayInVnd: NonNegativeVndSchema,
    weekInVnd: NonNegativeVndSchema,
    cycleInVnd: NonNegativeVndSchema,
    bankAccounts: z.array(PublicBankAccountSchema),
    categories: z.array(OverviewCategorySchema),
    transactions: z.array(TransactionSchema),
    anomalies: z.array(AnomalyViewSchema),
  }),
);
export type BudgetOverviewResponse = z.infer<typeof BudgetOverviewResponseSchema>;

/** One category of a closed week or cycle: its limit and net spending, as they were at closing (ADR 0098). */
export const HistoryCategorySchema = z.object({
  categoryId: IdSchema,
  name: z.string().min(1),
  priority: PrioritySchema,
  limitVnd: NonNegativeVndSchema,
  spentVnd: NonNegativeVndSchema,
});
export type HistoryCategory = z.infer<typeof HistoryCategorySchema>;

/**
 * One row of the over-limit list (ADR 0105): the excess of a closed week of the running cycle or an
 * earlier one, with the deduction it caused. Integer VND. `deductedFromWeekIndex` and
 * `deductedFromWeekFirstDay` are null when nothing was deducted or the excess became penalty debt.
 */
export const OverLimitItemSchema = z.object({
  cycleId: IdSchema,
  cycleSequence: z.number().int().positive(),
  weekIndex: z.number().int().positive(),
  weekFirstDay: IsoDateSchema,
  weekLastDay: IsoDateSchema,
  categoryId: IdSchema,
  categoryName: z.string().min(1),
  shortCode: z.string().min(1),
  priority: PrioritySchema,
  weeklyLimitVnd: NonNegativeVndSchema,
  spentVnd: NonNegativeVndSchema,
  excessVnd: NonNegativeVndSchema,
  deductionVnd: NonNegativeVndSchema,
  deductedFromWeekIndex: z.number().int().positive().nullable(),
  deductedFromWeekFirstDay: IsoDateSchema.nullable(),
  penaltyDebt: z.boolean(),
  /** Outgoing receipts booked to the category in that week. */
  receiptCount: z.number().int().nonnegative(),
});
export type OverLimitItem = z.infer<typeof OverLimitItemSchema>;

/** `GET /budget/over-limit`, newest cycle first, oldest week first within a cycle. */
export const OverLimitResponseSchema = okOrError(z.object({ items: z.array(OverLimitItemSchema) }));
export type OverLimitResponse = z.infer<typeof OverLimitResponseSchema>;

/** Summary of one closed week. `penaltyVnd` is the over-limit deduction; `faultPenaltyVnd` is the rules penalty. */
export const WeekSummarySchema = z.object({
  cycleId: IdSchema,
  cycleSequence: z.number().int().positive(),
  weekIndex: z.number().int().positive(),
  firstDay: IsoDateSchema,
  plannedVnd: NonNegativeVndSchema,
  spentVnd: NonNegativeVndSchema,
  overLimitVnd: NonNegativeVndSchema,
  penaltyVnd: NonNegativeVndSchema,
  faultPoints: z.number().int().nonnegative(),
  faultPenaltyVnd: NonNegativeVndSchema,
  categories: z.array(HistoryCategorySchema),
  /** The week overlaps a special-mode period, so it is neither clean nor not (ADR 0154). */
  neutral: z.boolean().optional(),
});
export type WeekSummary = z.infer<typeof WeekSummarySchema>;

/** Summary of one cycle: the sum of its closed weeks. */
export const CycleSummarySchema = z.object({
  cycleId: IdSchema,
  sequence: z.number().int().positive(),
  firstDay: IsoDateSchema,
  lastDay: IsoDateSchema,
  state: CycleStateSchema,
  trial: z.boolean(),
  weeks: z.number().int().positive(),
  weeksClosed: z.number().int().nonnegative(),
  cleanWeeks: z.number().int().nonnegative(),
  plannedVnd: NonNegativeVndSchema,
  spentVnd: NonNegativeVndSchema,
  overLimitVnd: NonNegativeVndSchema,
  penaltyVnd: NonNegativeVndSchema,
  faultPoints: z.number().int().nonnegative(),
  faultPenaltyVnd: NonNegativeVndSchema,
  categories: z.array(HistoryCategorySchema),
});
export type CycleSummary = z.infer<typeof CycleSummarySchema>;

const pagedOf = <T extends z.ZodTypeAny>(item: T) =>
  okOrError(
    z.object({
      items: z.array(item),
      page: z.number().int().positive(),
      pageSize: z.number().int().positive(),
      total: z.number().int().nonnegative(),
    }),
  );

/** `GET /budget/history/weeks`, newest week first, paged (ADR 0098). */
export const BudgetHistoryWeeksResponseSchema = pagedOf(WeekSummarySchema);
export type BudgetHistoryWeeksResponse = z.infer<typeof BudgetHistoryWeeksResponseSchema>;
/** `GET /budget/history/cycles`, newest cycle first, paged (ADR 0098). */
export const BudgetHistoryCyclesResponseSchema = pagedOf(CycleSummarySchema);
export type BudgetHistoryCyclesResponse = z.infer<typeof BudgetHistoryCyclesResponseSchema>;
/** A booked transaction of a closed period, as the sync export lists it. `memo` is untrusted text. */
export const HistoryTransactionSchema = z.object({
  id: IdSchema,
  occurredAt: IsoDateTimeSchema,
  amountVnd: NonNegativeVndSchema,
  direction: z.enum(["in", "out"]),
  memo: z.string(),
  categoryId: IdSchema.nullable(),
});
export type HistoryTransaction = z.infer<typeof HistoryTransactionSchema>;

/**
 * `GET /budget/history/export`: the whole history without paging, for the sync export. Each period
 * also lists the transactions booked to its categories (ADR 0098).
 */
export const BudgetHistoryExportResponseSchema = okOrError(
  z.object({
    weeks: z.array(WeekSummarySchema.extend({ transactions: z.array(HistoryTransactionSchema) })),
    cycles: z.array(CycleSummarySchema.extend({ transactions: z.array(HistoryTransactionSchema) })),
  }),
);
export type BudgetHistoryExportResponse = z.infer<typeof BudgetHistoryExportResponseSchema>;

/** A row of the accounts tab of `GET /budget/sheet` (ADR 0080). */
export const BudgetSheetAccountRowSchema = z.object({
  /** The bank account id. */
  entityId: IdSchema,
  cells: z.array(
    z.object({ field: z.string().min(1), value: CellValueSchema, editable: z.boolean() }),
  ),
  /** The categories the account manages. */
  categories: z.array(BudgetCategorySchema.pick({ id: true, name: true })),
  /** Amount per cycle: the sum of the cycle limits of `categories`. */
  cycleAmountVnd: NonNegativeVndSchema,
});
export type BudgetSheetAccountRow = z.infer<typeof BudgetSheetAccountRowSchema>;

/** `GET /budget/sheet`, the part that reads the accounts tab (ADR 0080). */
export const BudgetSheetAccountsResponseSchema = okOrError(
  z.object({
    cycle: BudgetCycleSchema.pick({ id: true, state: true, firstDay: true }),
    readOnly: z.boolean(),
    fixedCostsNote: z.string().nullable(),
    tabs: z.object({ accounts: z.array(BudgetSheetAccountRowSchema) }),
  }),
);
export type BudgetSheetAccountsResponse = z.infer<typeof BudgetSheetAccountsResponseSchema>;

/** `POST /budget/transactions/:id/category` (ADR 0111). */
export const CategoryCorrectionRequestSchema = z.object({ categoryId: IdSchema });
export type CategoryCorrectionRequest = z.infer<typeof CategoryCorrectionRequestSchema>;

/**
 * The week of the corrected transaction when it has closed: the total excess of the week after the
 * recomputation, and its over-limit rows (the same rows as `GET /budget/over-limit`). Integer VND.
 */
export const CategoryCorrectionWeekSchema = z.object({
  cycleId: IdSchema,
  weekIndex: z.number().int().positive(),
  excessVnd: NonNegativeVndSchema,
  items: z.array(OverLimitItemSchema),
});
export type CategoryCorrectionWeek = z.infer<typeof CategoryCorrectionWeekSchema>;

export const CategoryCorrectionResponseSchema = okOrError(
  z.object({
    result: z.enum(["reclassified", "unchanged"]),
    /** Null when the week is still open: nothing was recomputed. */
    week: CategoryCorrectionWeekSchema.nullable(),
  }),
);
export type CategoryCorrectionResponse = z.infer<typeof CategoryCorrectionResponseSchema>;
