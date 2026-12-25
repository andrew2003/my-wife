import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, okOrError } from "../common";
import { ReasonKindSchema } from "../monitor/enums";
import { TaskSchema } from "./entities";

/** The session as the schedule service returns it from its routes (stored fields plus derived ones). */
export const SessionViewSchema = z.object({
  id: IdSchema,
  taskId: IdSchema,
  startedAt: IsoDateTimeSchema,
  durationMinutes: z.number().int().positive(),
  endedAt: IsoDateTimeSchema.nullable(),
  plannedEndAt: IsoDateTimeSchema,
  remainingSeconds: z.number().int().nonnegative(),
  phase: z.enum(["work", "break", "done"]),
  monitoringPaused: z.boolean(),
  break: z
    .object({
      kind: z.enum(["break", "long_break"]),
      startedAt: IsoDateTimeSchema,
      endsAt: IsoDateTimeSchema,
      remainingSeconds: z.number().int().nonnegative(),
    })
    .nullable(),
  /** The running user pause; the work clock stands still until it is resumed or `endsAt` passes. */
  pause: z.object({ startedAt: IsoDateTimeSchema, endsAt: IsoDateTimeSchema }).nullable().default(null),
  /** 1-based place of this pomodoro in its block, and how many the block holds. */
  pomodoroIndex: z.number().int().positive().default(1),
  pomodoroCount: z.number().int().positive().default(1),
  /** Why the user stopped early (ADR 0094); null while running, on a natural end and with no reason. */
  stopReason: ReasonKindSchema.nullable().default(null),
  /**
   * True when an end before the planned end is not "finished early": a forced carry, or a stop with
   * no reason while the task stayed open; else absent (ADR 0162).
   */
  endedByCarryOver: z.boolean().optional(),
  serverNow: IsoDateTimeSchema,
});

/** `POST /sessions/:id/pause` and `POST /sessions/:id/resume`: no body. */
export const PauseSessionResponseSchema = okOrError(z.object({ session: SessionViewSchema }));
export const ResumeSessionResponseSchema = PauseSessionResponseSchema;

/** 409 refusals of the two routes. */
export const PAUSE_SESSION_ERROR_CODES = [
  /** The user's `monitor.breaks_per_day` pauses of today are used up. */
  "break.quota_exceeded",
  "break.already_running",
  "schedule.session_invalid_state",
] as const;
export const RESUME_SESSION_ERROR_CODES = ["break.not_running"] as const;

/** `POST /tasks/:id/finish-early`: no body. `:id` is the occurrence id of `GET /timetable-rows/day/:date`. */
export const FinishEarlyResponseSchema = okOrError(
  z.object({ task: TaskSchema, session: SessionViewSchema.nullable() }),
);

/** `POST /tasks/:id/leave`. */
export const LeaveRequestSchema = z.object({ reason: z.string().trim().min(1) });

export const LeaveRecordSchema = z.object({
  id: IdSchema,
  taskId: IdSchema,
  day: IsoDateSchema,
  reason: z.string().min(1),
  monitored: z.boolean(),
  requestedAt: IsoDateTimeSchema,
});

export const LeaveResponseSchema = okOrError(
  z.object({ leave: LeaveRecordSchema, task: TaskSchema }),
);

/** 409 refusals of the two routes. The web maps each code to a locale key. */
export const FINISH_EARLY_ERROR_CODES = [
  "schedule.finish_early_invalid_state",
  "schedule.finish_early_subtasks_open",
] as const;
export const LEAVE_ERROR_CODES = [
  "schedule.leave_already_started",
  /** `details.limit` is the user's `schedule.leave_per_week`. */
  "schedule.leave_limit_reached",
] as const;
export const LeaveLimitDetailsSchema = z.object({ limit: z.number().int().nonnegative() });

/**
 * The focus session routes of schedule (ADR 0091): `GET /sessions/active?taskId=`,
 * `GET /sessions/:id` and `POST /sessions/:id/stop` (no body). `get` and `stop` refuse with 404
 * `schedule.session_not_found`. `active` answers 200 with `session: null` when no session is
 * running (ADR 0131).
 */
export const ActiveSessionResponseSchema = okOrError(
  z.object({ session: SessionViewSchema.nullable() }),
);
export const GetSessionResponseSchema = okOrError(z.object({ session: SessionViewSchema }));
export const StopSessionResponseSchema = GetSessionResponseSchema;

/**
 * `POST /sessions/start` (ADR 0094). The start time is the server time; a client time is ignored.
 * `durationMinutes` defaults to the user's `schedule.pomodoro_work_minutes`. 404
 * `schedule.task_not_in_plan`; 409 `schedule.session_invalid_state`, `schedule.session_already_active`.
 */
export const StartSessionRequestSchema = z.object({
  taskId: IdSchema,
  durationMinutes: z.number().int().positive().optional(),
});
export const StartSessionResponseSchema = GetSessionResponseSchema;
export const START_SESSION_ERROR_CODES = [
  "schedule.session_invalid_state",
  "schedule.session_already_active",
] as const;

/** `POST /sessions/:id/stop` body (ADR 0094, Q-0029). Optional: a stop with no body keeps no reason. */
export const StopSessionRequestSchema = z.object({ reason: ReasonKindSchema.optional() });
export type StopSessionRequest = z.infer<typeof StopSessionRequestSchema>;
