import { z } from "zod";
import {
  ApiErrorSchema,
  IdSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  okOrError,
  TimeOfDaySchema,
  WeekdaySchema,
} from "../common";

/** Timetable sheet and day-off routes (ADR 0054, spec 20 section 1a). */
export const TimetableRowTypeSchema = z.enum(["task", "routine_block"]);
/** How a row looks on screen (ADR 0060). Fault rules read `type` only, never this. */
export const TimetableDisplayTypeSchema = z.enum(["work", "study", "routine", "rest"]);

const rowFields = {
  /** Local `HH:MM`. */
  start: TimeOfDaySchema,
  end: TimeOfDaySchema,
  name: z.string().trim().min(1),
  type: TimetableRowTypeSchema,
  monitored: z.boolean(),
  repeatDays: z.array(WeekdaySchema).min(1),
};

/** A lowering or removal of a monitored block that waits for the next week start. */
export const PendingChangeSchema = z.object({
  start: rowFields.start,
  end: rowFields.end,
  monitored: rowFields.monitored,
  repeatDays: rowFields.repeatDays,
  /** UTC instant of the next week start, for display. */
  effectiveFrom: IsoDateTimeSchema,
  /** Local date from which the change applies. */
  effectiveDate: IsoDateSchema,
  /** Present when the pending change removes the row (ADR 0056). */
  removal: z.literal(true).optional(),
});

export const TimetableRowSchema = z.object({
  id: IdSchema,
  ...rowFields,
  displayType: TimetableDisplayTypeSchema,
  locked: z.boolean(),
  pendingChange: PendingChangeSchema.nullable(),
});

/** Body of `POST /timetable-rows` and `PUT /timetable-rows/:id`. */
export const SaveTimetableRowRequestSchema = z.object({
  ...rowFields,
  /** Left out: a new row, or one whose `type` changes, derives it; otherwise it is kept. */
  displayType: TimetableDisplayTypeSchema.optional(),
});

/** One entry of `error.details` of the 422 `schedule.row_invalid`. */
export const TimetableRowProblemSchema = z.union([
  z.object({
    code: z.enum(["required", "end_before_start"]),
    field: z.enum(["start", "end", "name", "type", "displayType", "repeatDays"]),
  }),
  z.object({
    code: z.literal("overlap"),
    field: z.literal("start"),
    day: WeekdaySchema,
    otherRowId: IdSchema,
  }),
]);

export const RowInvalidErrorSchema = z.object({
  code: z.literal("schedule.row_invalid"),
  message: z.string().optional(),
  details: z.array(TimetableRowProblemSchema).min(1),
});

/** `GET /timetable-rows`. */
export const TimetableRowsResponseSchema = okOrError(
  z.object({ rows: z.array(TimetableRowSchema) }),
);

/** `POST /timetable-rows/:id/open` and `.../cancel-pending`: no request body. */
export const TimetableRowResponseSchema = okOrError(z.object({ row: TimetableRowSchema }));

/** `POST /timetable-rows` and `PUT /timetable-rows/:id`. */
export const SaveTimetableRowResponseSchema = z.union([
  z.object({ ok: z.literal(true), data: z.object({ row: TimetableRowSchema }) }),
  z.object({ ok: z.literal(false), error: RowInvalidErrorSchema }),
  z.object({
    ok: z.literal(false),
    error: ApiErrorSchema.refine((e) => e.code !== "schedule.row_invalid"),
  }),
]);

/** `DELETE /timetable-rows/:id`: null when gone at once, else the row with its pending removal. */
export const DeleteTimetableRowResponseSchema = okOrError(
  z.object({ row: TimetableRowSchema.nullable() }),
);

/** Body of `POST /days-off`. */
export const DayOffRequestSchema = z.object({ date: IsoDateSchema });
/** Path of `DELETE /days-off/:date`. */
export const DayOffParamsSchema = z.object({ date: IsoDateSchema });
/** `GET /days-off`, `POST /days-off` and `DELETE /days-off/:date`: all marked days, sorted. */
export const DaysOffResponseSchema = okOrError(z.object({ dates: z.array(IsoDateSchema) }));
