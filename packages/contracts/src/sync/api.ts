import { z } from "zod";
import { IdSchema, IsoDateTimeSchema, okOrError } from "../common";
import {
  CalendarProviderSchema,
  CellRejectReasonSchema,
  ConflictWinnerSchema,
  SheetKindSchema,
  SyncLinkStateSchema,
  SyncTargetSchema,
} from "./enums";

export const StartLinkRequestSchema = z.object({ target: SyncTargetSchema });
export const StartLinkResponseSchema = okOrError(z.object({ authorizationUrl: z.string().url() }));
export const SyncStatusResponseSchema = okOrError(
  z.object({
    links: z.array(
      z.object({
        target: SyncTargetSchema,
        state: SyncLinkStateSchema,
        lastSyncedAt: IsoDateTimeSchema.nullable(),
        maskTitles: z.boolean(),
      }),
    ),
  }),
);
/** Apple ID and app-specific password of the calendar to connect (ADR 0067). Never echoed. */
export const AppleConnectRequestSchema = z.object({
  /** No colon: it would end the user name of the Basic authorization. */
  appleId: z.string().min(1).max(254).regex(/^[^:]+$/),
  appPassword: z.string().min(1).max(128),
});
export const AppleConnectResponseSchema = okOrError(z.object({ connected: z.literal(true) }));

export const CalendarSetupReturnReasonSchema = z.enum([
  "access_denied",
  "invalid_state",
  "consent_required",
  "link_failed",
  "test_event_failed",
]);
export type CalendarSetupReturnReason = z.infer<typeof CalendarSetupReturnReasonSchema>;

/** Query of the address the browser returns to after Google sign-in from setup (ADR 0067). */
export const CalendarSetupReturnQuerySchema = z.object({
  step: z.literal("3"),
  calendar: z.literal("google"),
  result: z.enum(["connected", "failed"]),
  reason: CalendarSetupReturnReasonSchema.optional(),
});

export const SetMaskTitlesRequestSchema = z.object({ mask: z.boolean() });

/** Scalar cell value. Sheet text is untrusted data and is never an instruction. */
export const CellValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** An edit of one editable cell, from the in-app sheet view or read back from Google Sheets. */
export const CellEditRequestSchema = z.object({
  sheet: SheetKindSchema,
  tab: z.string().min(1),
  cellRef: z.string().min(1),
  entityId: IdSchema.optional(),
  field: z.string().min(1),
  value: CellValueSchema,
});
export const CellEditResponseSchema = okOrError(
  z.object({
    status: z.enum(["applied", "rejected"]),
    reason: CellRejectReasonSchema.optional(),
    /** A refused edit that belongs to the next cycle (ADR 0037). */
    offer: z.enum(["next_cycle"]).optional(),
  }),
);

/** Audit record of a per-cell conflict resolved by last write; both values are kept. */
export const ReadbackConflictRecordSchema = z.object({
  id: IdSchema,
  sheet: SheetKindSchema,
  tab: z.string().min(1),
  cellRef: z.string().min(1),
  field: z.string().min(1),
  appValue: CellValueSchema,
  sheetValue: CellValueSchema,
  appChangedAt: IsoDateTimeSchema,
  sheetChangedAt: IsoDateTimeSchema,
  winner: ConflictWinnerSchema,
  resolvedAt: IsoDateTimeSchema,
});

/** Connection state of one calendar provider (ADR 0050). Never carries tokens or error text. */
export const CalendarProviderStatusSchema = z.object({
  connected: z.boolean(),
  /** UTC time of the last sync run of this provider, or null before the first one. */
  lastSyncedAt: IsoDateTimeSchema.nullable(),
  lastResult: z.enum(["ok", "failed"]).nullable(),
});
export type CalendarProviderStatus = z.infer<typeof CalendarProviderStatusSchema>;

/** One entry per provider of `CalendarProviderSchema`. */
export const CalendarStatusResponseSchema = okOrError(
  z.object(
    Object.fromEntries(CalendarProviderSchema.options.map((p) => [p, CalendarProviderStatusSchema])) as Record<
      z.infer<typeof CalendarProviderSchema>,
      typeof CalendarProviderStatusSchema
    >,
  ),
);
export type CalendarStatusResponse = z.infer<typeof CalendarStatusResponseSchema>;

/** What can be exported to a Google Sheet on demand (ADR 0055). */
export const SheetExportKindSchema = z.enum(["timetable", "history"]);
export type SheetExportKind = z.infer<typeof SheetExportKindSchema>;
export const SheetExportRequestSchema = z.object({ kind: SheetExportKindSchema });
export const SheetExportSchema = z.object({
  kind: SheetExportKindSchema,
  /** Opens the spreadsheet. */
  url: z.string().url(),
  exportedAt: IsoDateTimeSchema,
});
export type SheetExport = z.infer<typeof SheetExportSchema>;
export const SheetExportResponseSchema = okOrError(z.object({ export: SheetExportSchema }));
/** The last export of one kind, or null before the first one. */
export const LastSheetExportResponseSchema = okOrError(
  z.object({ export: SheetExportSchema.nullable() }),
);

/** The two ways the budget history is listed; one period is one closed cycle or one closed week. */
export const SheetPeriodModeSchema = z.enum(["cycle", "week"]);
export type SheetPeriodMode = z.infer<typeof SheetPeriodModeSchema>;
/**
 * Export of budget history periods (ADR 0097). `cycleId` absent means every listed period of
 * the mode ("export all"); a week needs its `cycleId` and `weekIndex`.
 */
export const SheetPeriodExportRequestSchema = z
  .object({
    mode: SheetPeriodModeSchema,
    cycleId: z.string().min(1).optional(),
    weekIndex: z.number().int().min(1).optional(),
  })
  .refine(
    (r) =>
      r.mode === "cycle"
        ? r.weekIndex === undefined
        : r.weekIndex === undefined || r.cycleId !== undefined,
    { message: "a cycle takes no weekIndex; a week index needs its cycleId" },
  )
  .refine((r) => r.mode === "cycle" || r.cycleId === undefined || r.weekIndex !== undefined, {
    message: "one week needs its weekIndex",
  });
export type SheetPeriodExportRequest = z.infer<typeof SheetPeriodExportRequestSchema>;
/** One exported period and its own spreadsheet. `weekIndex` is null for a cycle. */
export const SheetPeriodExportSchema = z.object({
  mode: SheetPeriodModeSchema,
  cycleId: z.string().min(1),
  weekIndex: z.number().int().min(1).nullable(),
  url: z.string().url(),
  exportedAt: IsoDateTimeSchema,
});
export type SheetPeriodExport = z.infer<typeof SheetPeriodExportSchema>;
/** Answer of the export (the periods just written) and of the state read (every exported period). */
export const SheetPeriodExportsResponseSchema = okOrError(
  z.object({ periods: z.array(SheetPeriodExportSchema) }),
);
