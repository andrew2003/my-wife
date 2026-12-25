import { z } from "zod";
import { IsoDateSchema, IsoDateTimeSchema, TimeOfDaySchema, okOrError } from "../common";
import { PhotoGradeSchema, RoutineKindSchema, RoutineLevelSchema } from "./enums";
import { WakeChallengeSchema } from "./api";

/** Routines screen and routes (ADR 0114). */

/** Id of a routine: a starter id (`wake`, `sleep`, `lunch`, `dinner`, ...) or a generated one. */
export const RoutineIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

export const RoutineCheckinMethodSchema = z.enum(["photo_challenge", "button", "web_activity"]);
export type RoutineCheckinMethod = z.infer<typeof RoutineCheckinMethodSchema>;

/** Commit settings, stored and returned at every level so "Edit" can set them before Commit. */
export const RoutineCommitSettingsSchema = z.object({
  method: RoutineCheckinMethodSchema,
  graceMinutes: z.number().int().nonnegative(),
  faultWeight: z.number().int().nonnegative(),
});

/** Mark of one local day, decided by code from recorded facts. */
export const RoutineDayMarkSchema = z.enum(["kept", "late", "none"]);
export type RoutineDayMark = z.infer<typeof RoutineDayMarkSchema>;

export const RoutineWeekDaySchema = z.object({ date: IsoDateSchema, mark: RoutineDayMarkSchema });

/** A lowering from `commit` waits for the next week. */
export const RoutinePendingChangeSchema = z.object({
  to: RoutineLevelSchema,
  effectiveFrom: IsoDateTimeSchema,
});

/** What the service enforces now; differs from `time` and `commit` while a change is held. */
export const RoutineInForceSchema = RoutineCommitSettingsSchema.extend({
  time: TimeOfDaySchema,
  /** Local time the grace counts from: the window end of a meal, otherwise `time`. */
  dueTime: TimeOfDaySchema,
});

export const RoutineHeldFieldSchema = z.enum(["time", "method", "graceMinutes", "faultWeight"]);
export type RoutineHeldField = z.infer<typeof RoutineHeldFieldSchema>;

/** An edited value that is not in force yet; the new value is in `time` or `commit`. */
export const RoutineHeldChangeSchema = z.object({
  field: RoutineHeldFieldSchema,
  effectiveFrom: IsoDateTimeSchema,
});

export const RoutineViewSchema = z.object({
  id: RoutineIdSchema,
  kind: RoutineKindSchema,
  /** Null for a starter routine; the web names it by kind from the locale files. */
  name: z.string().min(1).nullable(),
  /** Local time of day in `calendar.time_zone`. */
  time: TimeOfDaySchema,
  /** Remind this many minutes before `time`. */
  leadMinutes: z.number().int().nonnegative(),
  level: RoutineLevelSchema,
  commit: RoutineCommitSettingsSchema,
  pendingChange: RoutinePendingChangeSchema.nullable(),
  inForce: RoutineInForceSchema,
  /** Empty when nothing is held. */
  heldChanges: z.array(RoutineHeldChangeSchema),
  /** The seven local days of the running week, from `calendar.week_start_day`. */
  week: z.array(RoutineWeekDaySchema).length(7),
  /** Consecutive kept days ending today (or yesterday while today is still open). */
  streak: z.number().int().nonnegative(),
});
export type RoutineView = z.infer<typeof RoutineViewSchema>;

export const ListRoutinesResponseSchema = okOrError(
  z.object({ today: IsoDateSchema, routines: z.array(RoutineViewSchema) }),
);

export const ChangeRoutineLevelRequestSchema = z.object({
  routineId: RoutineIdSchema,
  from: RoutineLevelSchema,
  to: RoutineLevelSchema,
});
export const RoutineLevelChangeSchema = z.object({
  routineId: RoutineIdSchema,
  /** Level that stays in force until `effectiveFrom`. */
  from: RoutineLevelSchema,
  to: RoutineLevelSchema,
  effectiveFrom: IsoDateTimeSchema,
  cancelled: z.boolean().optional(),
});
export const ChangeRoutineLevelResponseSchema = okOrError(
  z.object({ change: RoutineLevelChangeSchema }),
);

export const CancelRoutineLevelChangeResponseSchema = okOrError(
  z.object({ cancelled: z.literal(true) }),
);

export const RecordRoutineCheckinRequestSchema = z.object({ routineId: RoutineIdSchema });
export const RecordRoutineCheckinResponseSchema = okOrError(z.object({ recorded: z.boolean() }));

/** A new routine starts at `remind`, `track` or `commit`. */
export const CreateRoutineRequestSchema = z.object({
  name: z.string().trim().min(1).max(60),
  time: TimeOfDaySchema,
  level: z.enum(["remind", "track", "commit"]),
});
export const CreateRoutineResponseSchema = okOrError(z.object({ routine: RoutineViewSchema }));

export const UpdateRoutineRequestSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  time: TimeOfDaySchema.optional(),
  leadMinutes: z.number().int().nonnegative().optional(),
  commit: RoutineCommitSettingsSchema.partial().optional(),
});
export const UpdateRoutineResponseSchema = okOrError(z.object({ routine: RoutineViewSchema }));

/** Deleting a routine at `commit` follows the lowering rule: it stays until next week. */
export const DeleteRoutineResponseSchema = okOrError(
  z.object({ deleted: z.boolean(), pendingChange: RoutinePendingChangeSchema.nullable() }),
);

export const WakeChallengeStateSchema = z.enum(["sent", "received", "graded"]);

/** Today's wake challenge for the morning banner. */
export const WakeTodayViewSchema = WakeChallengeSchema.extend({
  state: WakeChallengeStateSchema,
  grade: PhotoGradeSchema.nullable(),
  wakeAt: IsoDateTimeSchema,
  /** Send time of the accepted photo; set only for a passing photo. */
  wakeTime: IsoDateTimeSchema.nullable(),
  minutesLate: z.number().int().nonnegative().nullable(),
  /** Decided by code from the wake time and the routine's grace; null until a photo passes. */
  onTime: z.boolean().nullable(),
});
export const WakeTodayResponseSchema = okOrError(
  z.object({ wake: WakeTodayViewSchema.nullable() }),
);
