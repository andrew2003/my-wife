import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, okOrError } from "../common";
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
  serverNow: IsoDateTimeSchema,
});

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
