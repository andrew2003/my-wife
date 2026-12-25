import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, okOrError } from "../common";
import {
  DailyRhythmEntrySchema,
  RoutineBlockSchema,
  ScheduleWeekSchema,
  SpecialModePeriodSchema,
  TaskSchema,
} from "./entities";
import {
  CheckinKindSchema,
  PhotoGradeSchema,
  RoutineLevelSchema,
  SpecialModeKindSchema,
} from "./enums";
import { PendingChangeSchema, TimetableDisplayTypeSchema } from "./timetable";

export const CreateTaskRequestSchema = TaskSchema.omit({
  id: true,
  state: true,
  carriedCount: true,
}).partial({
  window: true,
  energyLevel: true,
  definitionOfDone: true,
  parentRecurrenceId: true,
  estimatedMinutes: true,
});
/** `GET /weeks/current`: the latest week of the user; 404 `schedule.week_not_found` when none. */
export const CurrentWeekResponseSchema = okOrError(z.object({ week: ScheduleWeekSchema }));

export const CreateTaskResponseSchema = okOrError(z.object({ task: TaskSchema }));

export const StartTaskRequestSchema = z.object({ taskId: IdSchema });
/** Ticking done never triggers a chat message. */
export const CompleteTaskRequestSchema = z.object({ taskId: IdSchema });

/** `GET /tasks/:id`: the caller's task of any day (ADR 0161); else 404 `schedule.task_not_in_plan`. */
export const GetTaskResponseSchema = okOrError(z.object({ task: TaskSchema }));
/** `POST /tasks/start`: the task after the change, now `in_progress`. */
export const StartTaskResponseSchema = okOrError(z.object({ task: TaskSchema }));
/** `POST /tasks/complete`: the task after the change, now `done`. */
export const CompleteTaskResponseSchema = okOrError(z.object({ task: TaskSchema }));

export const PlanWeekResponseSchema = okOrError(
  z.object({
    week: ScheduleWeekSchema,
    overloaded: z.boolean(),
    overloadMinutes: z.number().int().nonnegative(),
  }),
);

export const PickTopTasksRequestSchema = z.object({
  date: IsoDateSchema,
  taskIds: z.array(IdSchema),
});
export const RhythmResponseSchema = okOrError(z.object({ entry: DailyRhythmEntrySchema }));

export const StartSpecialModeRequestSchema = z.object({
  kind: SpecialModeKindSchema,
  from: IsoDateTimeSchema,
  to: IsoDateTimeSchema,
  reasonText: z.string().optional(),
});
export const StartSpecialModeResponseSchema = okOrError(
  z.object({ period: SpecialModePeriodSchema, daysUsedInCycle: z.number().int().nonnegative() }),
);

export const SetRoutineLevelRequestSchema = z.object({
  block: RoutineBlockSchema.pick({ routine: true }),
  level: RoutineLevelSchema,
});
export const SetRoutineLevelResponseSchema = okOrError(
  z.object({ level: RoutineLevelSchema, effectiveFrom: IsoDateTimeSchema }),
);

export const RecordCheckinRequestSchema = z.object({
  kind: CheckinKindSchema,
  taskId: IdSchema.optional(),
  /** The send time of the check-in is the hard fact; never the client clock. */
  channelMessageId: z.string().optional(),
});

export const WakeChallengeSchema = z.object({
  challengeId: IdSchema,
  messageKey: z.string().min(1),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  expiresAt: IsoDateTimeSchema,
});
export const WakeGradeResultSchema = z.object({
  challengeId: IdSchema,
  grade: PhotoGradeSchema,
  gradedAt: IsoDateTimeSchema,
});

export const SolarLunarConversionRequestSchema = z.object({
  solar: IsoDateSchema.optional(),
  lunar: z
    .object({
      year: z.number().int(),
      month: z.number().int().min(1).max(12),
      day: z.number().int().min(1).max(30),
      leap: z.boolean(),
    })
    .optional(),
});

/** State of one block on one day (ADR 0046). */
export const BlockStateSchema = z.enum([
  "done",
  "missed",
  "in_progress",
  "upcoming",
  "finished_early",
  "leave_requested",
  "leave_granted",
]);
/** How a routine block is confirmed: a wake-up photo, a button, or a reminder only. */
export const BlockCheckinKindSchema = z.enum(["wake_photo", "button", "reminder_only", "none"]);

export const DayBlockRoutineSchema = z.object({
  routineId: z.string().min(1),
  checkinKind: BlockCheckinKindSchema,
  /** UTC time the reminder goes out, or null when none is sent. */
  reminderAt: IsoDateTimeSchema.nullable(),
});

export const DayBlockOccurrenceSchema = z.object({
  /** Plan task id (usable by sessions, finish-early and leave), a routine occurrence id, or null. */
  id: IdSchema.nullable(),
  state: BlockStateSchema,
  /** UTC instants of the block on this day. */
  startsAt: IsoDateTimeSchema,
  endsAt: IsoDateTimeSchema,
  /** Whole minutes between the block start and the real start or check-in; null when not applicable. */
  minutesLate: z.number().int().nonnegative().nullable(),
  /** Present only for a routine block whose routine is on. */
  routine: DayBlockRoutineSchema.nullable(),
  /** 1-based pomodoro the block is at and how many it holds (ADR 0094); null with no plan task. */
  pomodoroIndex: z.number().int().positive().nullable().default(null),
  pomodoroCount: z.number().int().positive().nullable().default(null),
});

export const DayBlockSchema = z.object({
  /** Timetable row id. */
  id: IdSchema,
  /** Local `HH:MM`. */
  start: z.string(),
  end: z.string(),
  name: z.string().min(1),
  type: z.enum(["task", "routine_block"]),
  displayType: TimetableDisplayTypeSchema,
  monitored: z.boolean(),
  repeatDays: z.array(z.string()),
  locked: z.boolean(),
  pendingChange: PendingChangeSchema.nullable(),
  occurrence: DayBlockOccurrenceSchema,
});

export const DayTimetableResponseSchema = okOrError(
  z.object({ date: IsoDateSchema, dayOff: z.boolean(), blocks: z.array(DayBlockSchema) }),
);

export const DayOutcomeSchema = z.enum([
  "all_done",
  "something_late",
  "in_progress",
  "nothing_yet",
]);

export const DaysQuerySchema = z.object({ from: IsoDateSchema, to: IsoDateSchema });

export const DayOutcomeEntrySchema = z.object({
  date: IsoDateSchema,
  dayOff: z.boolean(),
  outcome: DayOutcomeSchema,
  blocks: z.array(DayBlockSchema),
});

export const DaysResponseSchema = okOrError(
  z.object({ from: IsoDateSchema, to: IsoDateSchema, days: z.array(DayOutcomeEntrySchema) }),
);
