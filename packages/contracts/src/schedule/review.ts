import { z } from "zod";
import { IdSchema, IsoDateSchema, IsoDateTimeSchema, okOrError } from "../common";
import { FaultTypeSchema } from "../rules/enums";

/** A review sentence chosen by code: a locale key plus parameters; the text lives in the locale files. */
export const ReviewNoteSchema = z.object({
  messageKey: z.string().min(1),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
});
export type ReviewNote = z.infer<typeof ReviewNoteSchema>;

export const ReviewDayPlanSchema = z.object({
  day: IsoDateSchema,
  planned: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
});

const ReviewSuggestionSchema = z.object({
  kind: z.literal("adjust_durations"),
  informational: z.literal(true),
  messageKey: z.string(),
  overranCount: z.number().int().positive(),
  tasks: z.array(
    z.object({
      taskId: IdSchema,
      title: z.string(),
      estimatedMinutes: z.number().int(),
      actualMinutes: z.number().int(),
      suggestedMinutes: z.number().int(),
    }),
  ),
});

export const WeeklyReviewSchema = z.object({
  weekId: IdSchema,
  firstDay: IsoDateSchema,
  /** True while the week is still running: the numbers are the week so far. */
  open: z.boolean(),
  tasks: z.object({
    planned: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    carried: z.number().int().nonnegative(),
    open: z.number().int().nonnegative(),
    completedTasks: z.array(z.object({ id: IdSchema, title: z.string(), day: IsoDateSchema })),
    /** Seven entries, one per day of the week, in date order. */
    perDay: z.array(ReviewDayPlanSchema).length(7),
  }),
  /** Late starts and late wake-ups, counted from the recorded hard faults of the week. */
  late: z.object({ count: z.number().int().nonnegative() }),
  /** Sum of the ended work sessions that started in the week. */
  focus: z.object({ minutes: z.number().int().nonnegative() }),
  estimates: z.object({
    measured: z.number().int().nonnegative(),
    overran: z.number().int().nonnegative(),
    estimatedMinutes: z.number().int().nonnegative(),
    actualMinutes: z.number().int().nonnegative(),
  }),
  suggestions: z.array(ReviewSuggestionSchema),
  faults: z.object({
    totalPoints: z.number().int().nonnegative(),
    /** Maximum of the fault scale, from the `fault.week_scale_max` setting. */
    scaleMax: z.number().int().positive(),
    /** Consecutive finished weeks with no fault points, ending at this week or the one before. */
    cleanWeekStreak: z.number().int().nonnegative(),
    items: z.array(
      z.object({
        faultId: IdSchema,
        type: FaultTypeSchema,
        points: z.number().int().nonnegative(),
        occurredAt: IsoDateTimeSchema,
      }),
    ),
  }),
  spending: z.object({
    spentVnd: z.number().int().nonnegative(),
    overspentExcessVnd: z.number().int().nonnegative(),
    overspent: z.array(
      z.object({
        cycleId: IdSchema,
        weekIndex: z.number().int(),
        categoryId: IdSchema,
        weeklyLimitVnd: z.number().int(),
        spentVnd: z.number().int(),
        excessVnd: z.number().int(),
      }),
    ),
  }),
  notes: z.object({
    wentWell: z.array(ReviewNoteSchema),
    watchOut: z.array(ReviewNoteSchema),
  }),
});
export type WeeklyReview = z.infer<typeof WeeklyReviewSchema>;

export const WeeklyReviewResponseSchema = okOrError(z.object({ review: WeeklyReviewSchema }));
