import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, okOrError } from "../common";
import {
  CalendarProviderSchema,
  CellRejectReasonSchema,
  ConflictWinnerSchema,
  SheetKindSchema,
  SyncLinkStateSchema,
  SyncTargetSchema,
} from "./enums";

/** Screen the browser returns to after Google sign-in (ADR 0132). Never a URL. */
export const CalendarReturnDestinationSchema = z.enum(["setup", "calendar"]);
export type CalendarReturnDestination = z.infer<typeof CalendarReturnDestinationSchema>;
export const StartLinkRequestSchema = z.object({
  target: SyncTargetSchema,
  /** Only for the calendar link; absent means `setup`. */
  returnTo: CalendarReturnDestinationSchema.optional(),
});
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

/** Query of `/schedule/calendar` after Google sign-in started there (ADR 0132). */
export const CalendarScreenReturnQuerySchema = z.object({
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
  /** Which account is connected (the Apple ID); null when not connected or not known. */
  accountLabel: z.string().min(1).nullable(),
});
export type CalendarProviderStatus = z.infer<typeof CalendarProviderStatusSchema>;

/** One entry per provider of `CalendarProviderSchema`, and the next automatic sync. */
export const CalendarStatusResponseSchema = okOrError(
  z.object({
    ...(Object.fromEntries(
      CalendarProviderSchema.options.map((p) => [p, CalendarProviderStatusSchema]),
    ) as Record<z.infer<typeof CalendarProviderSchema>, typeof CalendarProviderStatusSchema>),
    /** UTC time of the next automatic sync, or null before the first one or with none connected. */
    nextAutoSyncAt: IsoDateTimeSchema.nullable(),
  }),
);
export type CalendarStatusResponse = z.infer<typeof CalendarStatusResponseSchema>;

const CountSchema = z.number().int().nonnegative();

/** "Sync now": one provider, or every chosen one when absent (ADR 0132). */
export const SyncCalendarNowRequestSchema = z
  .object({ provider: CalendarProviderSchema.optional() })
  .strict();
/** No provider error text: a failure is only `ok: false`. */
export const SyncCalendarNowResponseSchema = okOrError(
  z.object({
    results: z.array(
      z.object({ provider: CalendarProviderSchema, ok: z.boolean(), at: IsoDateTimeSchema }),
    ),
  }),
);

/** Events of one kind a provider holds this week, and whether they differ from the web. */
export const CalendarKindCellSchema = z.object({ count: CountSchema, differs: z.boolean() });
export const CalendarProviderReconciliationSchema = z.object({
  /** The provider could not be synced or read; nothing can be claimed about it. */
  failed: z.boolean(),
  /** This week's cells; null when the provider could not be read. */
  week: z
    .object({
      blocks: CalendarKindCellSchema,
      routines: CalendarKindCellSchema,
      reminders: CalendarKindCellSchema.nullable(),
    })
    .nullable(),
  /**
   * Over the whole `sync.calendar_horizon_weeks` horizon: what was found before the repair, how
   * much was repaired and what remains. A compare-only run repairs nothing.
   */
  missing: CountSchema,
  extra: CountSchema,
  different: CountSchema,
  repaired: CountSchema,
  remaining: CountSchema,
  inSync: z.boolean(),
});
export const CalendarReconciliationSchema = z.object({
  at: IsoDateTimeSchema,
  /** The week the cells cover: local dates in the user's time zone. */
  week: z.object({ firstDay: IsoDateSchema, lastDay: IsoDateSchema }),
  /** This week's events on the web; `reminders` is null while reminders are off. */
  web: z.object({
    blocks: CountSchema,
    routines: CountSchema,
    reminders: CountSchema.nullable(),
  }),
  /** Only chosen providers. */
  providers: z.object({
    google: CalendarProviderReconciliationSchema.optional(),
    apple: CalendarProviderReconciliationSchema.optional(),
  }),
  inSync: z.boolean(),
});
export type CalendarReconciliation = z.infer<typeof CalendarReconciliationSchema>;
/** Answer of the read and of the compare-only action; null when there is nothing to compare. */
export const CalendarReconciliationResponseSchema = okOrError(
  CalendarReconciliationSchema.nullable(),
);

export const DisconnectCalendarResponseSchema = okOrError(
  z.object({ disconnected: z.literal(true) }),
);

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
