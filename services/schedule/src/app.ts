import { planWeekRoutines } from "./routine-blocks";
import { applyCellEdit, buildSheet } from "./timetable-sheet";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "@my-wife/config";
import {
  CellEditRequestSchema,
  CompleteTaskRequestSchema,
  CreateTaskRequestSchema,
  DaysQuerySchema,
  IdSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  parseEvent,
  RecurrencePatternSchema,
  CreateRoutineRequestSchema,
  UpdateRoutineRequestSchema,
  RoutineLevelSchema,
  SETTINGS,
  SpecialModeKindSchema,
  StartTaskRequestSchema,
  SubtaskSchema,
  WeekPlannedItemSchema,
  type ActionItemReport,
  type EventEnvelope,
  type EventPayload,
  LeaveRequestSchema,
  StopSessionRequestSchema,
  DayOffParamsSchema,
  DayOffRequestSchema,
} from "@my-wife/contracts";
import { lateTaskItems } from "./action-items";
import { answerCarryOver, applyCarryOverReply, runDayEndJob, todayOf } from "./carry-over";
import { deriveDayOutcome } from "./day-outcome";
import { LunarRangeError } from "./lunar";
import { lunarOccurrences, materializeWeekRecurrences, type StoredRecurrence } from "./recurrence";
import { DEFAULT_SESSION_MAX_MINUTES, resolvePomodoroSettings } from "./pomodoro";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import {
  approveWeek,
  checkInOfflineTask,
  completeTask,
  createMemoryPlanStore,
  createWeek,
  runWeekBoundary,
  startTask,
  type PlanDeps,
  type PlanStore,
  type PlanSubtask,
  type PlanTask,
} from "./plan";
import {
  computeWeekLoad,
  copyTemplateIntoWeek,
  type TemplateTask,
  type WeekTemplate,
} from "./week-plan";
import { createMemoryLeaveStore, requestLeave, type LeaveStore } from "./leave";
import {
  createMemorySessionStore,
  finishEarly,
  runSessionJob,
  startSession,
  pauseSession,
  resumeSession,
  stopSession,
  viewSession,
  type SessionStore,
  type PauseResult,
} from "./sessions";
import { zonedInstant, zoneSetting } from "./review";
import {
  buildReview,
  type ReviewOverrunOptions,
  createMemoryLedgerStore,
  recordLedgerEvent,
  runReviewJob,
  type LedgerStore,
} from "./review";
import {
  isJudgedMethod,
  recordRoutineCheckin,
  resolveCommitSettings,
  runMissedCheckinsJob,
} from "./routine-commit";
import {
  createMemoryRoutineDefStore,
  ensureRoutineDefs,
  readingStoredWakeMethod,
  seedRoutineDefs,
  isDeleted,
  orderRoutines,
  isStarter,
  localDate,
  newCustomRoutineId,
  overlayFirstSeen,
  overlayRoutineSettings,
  holdLoosening,
  routineView,
  shiftWindow,
  stampLevelStart,
  weekStartAt,
  type TimeSpan,
  type RoutineDef,
  type RoutineDefStore,
} from "./routine-defs";
import type { RoutinePersistence, RoutineUnit } from "./routine-persistence";
import { followMovedTime } from "./routine-moved";
import type { FactPersistence } from "./fact-persistence";
import type { Outage, OutageDeps } from "./outages";
import {
  createMemoryHabitStore,
  runTaperingReview,
  runTaperingReviewForUser,
  type HabitStore,
} from "./routine-tapering";
import {
  buildStarterRoutines,
  changeRoutineLevel,
  nextWeekStart,
  cancelRoutineLevelChange,
  createMemoryRoutineStore,
  effectiveLevel,
  runRoutineReminderJob,
  type MenuSource,
  type RoutineStore,
} from "./routines";
import {
  createMemorySleepStore,
  recordWebActivity,
  runSleepJob,
  type ActivityRun,
  type SleepStore,
} from "./sleep";
import {
  applyPhotoGrade,
  createMemoryWakeStore,
  fakeChallengeGenerator,
  receiveWakePhoto,
  refuseWakePhoto,
  dropOversizeWakePhoto,
  releaseWakePhoto,
  runWakeJob,
  viewWakeToday,
  type MessageRef,
  type WakeDeps,
  type WakeStore,
} from "./wake";
import { isLateNightQuestionId, recordLateNightReason } from "./late-night";
import { answerMealCheckin, type CheckinReply } from "./meal-checkin-reply";
import { pressWakeButton } from "./wake-button";
import type { DayTemplateMinutes } from "./day-template";
import { createOnboardingHandler } from "./onboarding";
import { buildDayBlocks, type DayBlocksDeps } from "./day-blocks";
import {
  createTimetableRows,
  type RowContext,
  type SaveResult,
  type TimetableRows,
} from "./timetable-rows";
import type { TimetablePersistence } from "./timetable-persistence";
import { addDays } from "./week-plan";
import {
  covers,
  endedEvent,
  newPeriodId,
  planPeriod,
  resolveSpecialModeSettings,
  startedEvent,
  type SpecialModePeriod,
} from "./special-mode";

export const SERVICE_NAME = "schedule";

export type ScheduleDeps = ServiceDeps & {
  /** Time is a parameter so tests can simulate it. */
  now?: () => Date;
  /** Reads the user's settings (identity `GET /settings` in production). */
  readSettings?: (userId: string) => Promise<Record<string, unknown>>;
  /**
   * The reader of the jobs: it throws when the settings cannot be read, so the user is skipped.
   * Without it the jobs use `readSettings`.
   */
  readJobSettings?: (userId: string) => Promise<Record<string, unknown>>;
  /** Announces events on the bus; a no-op without NATS. */
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** How long a carry-over question stays open; defaults to 24 hours (ADR pending for a setting). */
  carryOverAskExpiryMs?: number;
  /** Longest work session; a longer request is refused (#1778). */
  sessionMaxMinutes?: number;
  /** How long past a task's day a session may still hold back its carry (#1778). */
  carryOverMaxSessionDeferMs?: number;
  /** Overrun thresholds of the weekly review duration suggestion; defaults in `review.ts`. */
  reviewOverrun?: Partial<ReviewOverrunOptions>;
  /** Plan storage port; in memory until the Drizzle store lands. */
  planStore?: PlanStore;
  /** Session storage port; in memory until the Drizzle store lands. */
  sessionStore?: SessionStore;
  /** Granted leave storage port; in memory until the Drizzle store lands. */
  leaveStore?: LeaveStore;
  /** Timetable rows and days off storage port; in memory without one. */
  timetableRows?: TimetableRows;
  /** Set together with durable timetable rows, which must be loaded before they are read. */
  timetablePersistence?: TimetablePersistence;
  /** Block lengths of the generated day template; defaults in `day-template.ts`. */
  templateMinutes?: DayTemplateMinutes;
  /** Fault and overspend ledger copies for the weekly review; in memory for now. */
  ledgerStore?: LedgerStore;
  /** `sleep_night` storage port; in memory until the Drizzle store lands. */
  sleepStore?: SleepStore;
  /** Routine level changes and meal reminders storage port; in memory for now. */
  routineStore?: RoutineStore;
  /** Per-user routines (name, time, lead, commit settings); in memory for now. */
  routineDefStore?: RoutineDefStore;
  /** Set together with durable routine stores, which must be loaded before they are read. */
  routinePersistence?: RoutinePersistence;
  /** Set together with durable check-in, wake, sleep and habit stores. */
  factPersistence?: FactPersistence;
  /**
   * Since when routine check-ins are held. A day that began earlier is never judged as missed,
   * and only a window the service saw open at `commit` is judged; the epoch when durable.
   */
  checkinsHeldSince?: Date;
  /** When the service was not running; nothing is blamed on a window that overlaps one. */
  outages?: readonly Outage[];
  observeStall?: OutageDeps["observeStall"];
  /** Regular-day flags for routine tapering; in memory without one. */
  habitStore?: HabitStore;
  /** How long a routine tapering proposal stays open; defaults to one week. */
  taperAskExpiryMs?: number;
  /** Today's dish from the budget menu (internal REST in production); none without budget. */
  menuSource?: MenuSource;
  /** Identity's `wake_photo` consent. Without it wake-up is not asked for one (tests). */
  hasWakePhotoConsent?: (userId: string) => Promise<boolean>;
  /** `wake` challenge storage port; in memory until the Drizzle store lands. */
  wakeStore?: WakeStore;
  /** Daily challenge text; the fake generator in M1. */
  generateWakeChallenge?: WakeDeps["generateChallenge"];
  /** notify `sendPhotoRequest` (internal REST in production); a no-op without notify. */
  sendPhotoRequest?: WakeDeps["sendPhotoRequest"];
  /** notify: the wake message, plain or with the I-am-up button; nothing without notify. */
  sendWakeMessage?: WakeDeps["sendWakeMessage"];
  /** Plain chat reply through notify; a no-op without notify. */
  sendReply?: (userId: string, message: MessageRef) => Promise<void>;
  /** False while a button reply stored by `upTo` is not handled; absent means replies are direct. */
  repliesDrained?: (upTo: Date) => Promise<boolean>;
  /** The answer to a check-in button, in chat and in Messages; `id` lists it once. */
  sendCheckinReply?: (userId: string, id: string, message: MessageRef) => Promise<void>;
  /** Hands the complete set of schedule action items to notify; a no-op without it. */
  publishActionItems?: (userId: string, items: ActionItemReport[]) => Promise<void>;
};

declare module "fastify" {
  interface FastifyInstance {
    /** False without any wake sender; the wake timer is then left off. */
    sendsWakePhotoRequests: boolean;
    /** Consumer of `onboarding.step_completed`; wired to NATS by main.ts and the dev runner. */
    onOnboardingStepCompleted: (event: EventEnvelope) => Promise<void>;
    /** Publishes each user's late-task action items; the caller passes `now`. */
    runActionItemJob: (now: Date) => Promise<{ checked: number; failed: string[] }>;
    /** Ends due sessions and announces `session.ended`; the caller passes `now`. */
    runSessionJob: (now: Date) => Promise<{ ended: string[]; failed: string[] }>;
    /** Advances the `sleep_night` machines and announces bedtime reminders; the caller passes `now`. */
    runSleepJob: (now: Date) => Promise<{ checked: number; failed: string[] }>;
    /** Sends the meal reminders whose window opened; the caller passes `now`. */
    runRoutineJob: (now: Date) => Promise<{ checked: number; failed: string[] }>;
    /** Consumer of `notify.reply_received` (check-in and carry-over buttons); wired by main.ts and dev runner. */
    onReplyReceived: (event: EventEnvelope) => Promise<void>;
    /** Proposes lower routine levels after stable streaks; the caller passes `now`. */
    runTaperingReview: (
      now: Date,
    ) => Promise<{ checked: number; proposed: number; failed: string[] }>;
    /** Sends the daily wake challenge once wake time is reached; the caller passes `now`. */
    runWakeJob: (now: Date) => Promise<{ checked: number; failed: string[] }>;
    /** Applies the grade of `ai.photo_graded` to its wake challenge. */
    onPhotoGraded: (event: EventEnvelope) => Promise<void>;
    /** Carries over or asks about the unfinished tasks of past days; the caller passes `now`. */
    runDayEndJob: (now: Date) => Promise<{ carried: string[]; asked: string[]; failed: string[] }>;
    /**
     * Closes ended weeks, announces due reviews and runs the tapering review of the users
     * reviewed; the caller passes `now`.
     */
    runWeekBoundaryJob: (
      now: Date,
    ) => Promise<{ closed: string[]; reviewed: string[]; failed: string[] }>;
    /** Announces the end of special-mode periods whose window passed; the caller passes `now`. */
    runSpecialModesJob: (now: Date) => Promise<{ ended: string[]; failed: string[] }>;
  }
}

/** Request body of `POST /sessions/start`; any client-supplied start time is ignored. */
function parseStartSession(body: unknown) {
  const b = (body ?? {}) as { taskId?: unknown; durationMinutes?: unknown };
  const taskId = IdSchema.safeParse(b.taskId);
  const d = b.durationMinutes;
  const durationOk = d === undefined || (typeof d === "number" && Number.isInteger(d) && d > 0);
  if (!taskId.success || !durationOk) return undefined;
  return { taskId: taskId.data, durationMinutes: d as number | undefined };
}

/** Without a settings source every answer falls back to its registry default. */
/** The missed check-in job looks two local days back; a deleted routine outlives that. */
const DELETED_KEPT_MS = 3 * 24 * 60 * 60_000;

const defaultReader = async (): Promise<Record<string, unknown>> => ({});

/**
 * Runs one job's calls one after another, so a timer tick and a request cannot both find the
 * same thing unsent.
 */
function oneAtATime() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  };
}

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: ScheduleDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });
  const now = deps.now ?? (() => new Date());
  const routineDefs = readingStoredWakeMethod(
    deps.routineDefStore ?? createMemoryRoutineDefStore(),
  );
  const routineStore = deps.routineStore ?? createMemoryRoutineStore();
  const baseSettings = deps.readSettings ?? defaultReader;
  /**
   * The first sight of a user with none recorded: now, or the start of the earliest day already
   * judged, so that a day with a fault never stops reading as missed (#1394).
   */
  const firstSightOf = (userId: string, raw: Record<string, unknown>): Date => {
    const day = routineStore.earliestJudgedDay(userId);
    if (!day) return now();
    const [y, mo, d] = day.split("-").map(Number) as [number, number, number];
    const midnight = zonedInstant(y, mo, d, 0, 0, zoneSetting(raw["calendar.time_zone"]));
    return new Date(Math.min(midnight, now().getTime()));
  };
  /** The routines a user edited are laid over their settings (`routine.commit.<routine>` etc.). */
  const withRoutines =
    (read: (userId: string) => Promise<Record<string, unknown>>, sights = false) =>
    async (userId: string): Promise<Record<string, unknown>> => {
      const base = await read(userId);
      await deps.routinePersistence?.load(userId);
      await deps.factPersistence?.load(userId);
      const defs = routineDefs.list(userId);
      if (defs.length > 0) return overlayRoutineSettings(base, defs, now());
      let firstSeen = routineStore.getFirstSeen(userId);
      if (!firstSeen && sights) {
        firstSeen = firstSightOf(userId, base).toISOString();
        routineStore.putFirstSeen(userId, firstSeen);
      }
      return firstSeen ? overlayFirstSeen(base, firstSeen) : base;
    };
  const readSettings = withRoutines(baseSettings);
  const readJobSettings = deps.readJobSettings ? withRoutines(deps.readJobSettings) : readSettings;
  /**
   * The readers of the day screen and of the jobs that judge a day. Their first read of a user
   * without stored routines is the first sight (#1394), which stands in for the seeding instant.
   */
  const readForScreen = withRoutines(baseSettings, true);
  const readForJob = withRoutines(deps.readJobSettings ?? baseSettings, true);
  const ledgers = deps.ledgerStore ?? createMemoryLedgerStore();
  const plan: PlanDeps = {
    store: deps.planStore ?? createMemoryPlanStore(),
    publish: deps.publish ?? (() => undefined),
    now,
    cycleFirstDays: (userId) => ledgers.cycleFirstDays(userId),
    zoneOf: async (userId) => zoneSetting((await readSettings(userId))["calendar.time_zone"]),
  };
  const timetableRows = deps.timetableRows ?? createTimetableRows();
  const { timetablePersistence } = deps;
  const onboard = createOnboardingHandler({
    timetableRows,
    // Seeded only once, so never from defaults while the settings cannot be read.
    readSettings: readJobSettings,
    locale: config.uiLanguage,
    now,
    templateMinutes: deps.templateMinutes,
  });
  app.decorate("onOnboardingStepCompleted", async (event: EventEnvelope) => {
    const unit = await timetablePersistence?.begin(event.userId);
    try {
      await onboard(event);
    } catch (err) {
      unit?.discard();
      throw err;
    }
    await unit?.commit();
  });
  const periods: SpecialModePeriod[] = [];
  /** Faults waived because they fall in a special-mode period: `userId:faultId` -> period id. */
  const specialWaivers = new Map<string, string>();
  const waiveInPeriods = (userId: string) => {
    for (const f of ledgers.faults(userId)) {
      const k = `${userId}:${f.faultId}`;
      if (specialWaivers.has(k)) continue;
      const p = periods.find((x) => x.userId === userId && covers(x, f.occurredAt));
      if (!p) continue;
      specialWaivers.set(k, p.id);
      ledgers.waiveFault(userId, f.faultId);
    }
  };

  const fail = (reply: { code(n: number): unknown }, status: number, code: string) => {
    reply.code(status);
    return { ok: false, error: { code } };
  };
  const userOf = (headers: Record<string, unknown>) => {
    const id = headers["x-user-id"];
    return typeof id === "string" && id ? id : undefined;
  };
  const taskView = ({ userId: _userId, completedLate: _late, ...task }: PlanTask) => task;

  app.post("/tasks", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const parsed = CreateTaskRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "schedule.invalid_request");
    const b = parsed.data;
    let defaultMinutes: number = SETTINGS["schedule.task_default_minutes"].default;
    if (b.estimatedMinutes === undefined) {
      const answer = (await readSettings(userId))["schedule.task_default_minutes"];
      if (typeof answer === "number" && Number.isInteger(answer) && answer > 0)
        defaultMinutes = answer;
    }
    const task: PlanTask = {
      id: randomUUID(),
      userId,
      title: b.title,
      day: b.day,
      window: b.window ?? null,
      estimatedMinutes: b.estimatedMinutes ?? defaultMinutes,
      energyLevel: b.energyLevel ?? null,
      definitionOfDone: b.definitionOfDone ?? null,
      monitoringProfile: b.monitoringProfile,
      kind: b.kind,
      state: "planned",
      carriedCount: 0,
      priority: "normal",
      pendingAsk: null,
      parentRecurrenceId: b.parentRecurrenceId ?? null,
    };
    plan.store.addTask(task);
    return { ok: true, data: { task: taskView(task) } };
  });

  const transition =
    (
      run: typeof startTask,
      schema: typeof StartTaskRequestSchema | typeof CompleteTaskRequestSchema,
    ) =>
    async (
      req: { headers: Record<string, unknown>; body: unknown },
      reply: { code(n: number): unknown },
    ) => {
      const userId = userOf(req.headers);
      if (!userId) return fail(reply, 401, "schedule.unauthenticated");
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return fail(reply, 400, "schedule.invalid_request");
      const res = await run(plan, userId, parsed.data.taskId);
      if (res.ok) return { ok: true, data: { task: taskView(res.task) } };
      if (res.error === "not_in_plan") return fail(reply, 404, "schedule.task_not_in_plan");
      return fail(
        reply,
        409,
        res.error === "subtasks_open"
          ? "schedule.task_subtasks_open"
          : "schedule.task_invalid_state",
      );
    };
  app.post("/tasks/start", transition(startTask, StartTaskRequestSchema));
  app.post("/tasks/complete", transition(completeTask, CompleteTaskRequestSchema));

  app.post("/tasks/carry-over-answer", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { taskId?: unknown; questionId?: unknown; value?: unknown };
    const taskId = IdSchema.safeParse(b.taskId);
    const questionId = IdSchema.safeParse(b.questionId);
    if (!taskId.success || !questionId.success || typeof b.value !== "string")
      return fail(reply, 400, "schedule.invalid_request");
    // A task is not moved on default settings: the question stays open until they can be read.
    let unreadable = false;
    const read = (id: string) =>
      readJobSettings(id).catch((err: unknown) => {
        unreadable = true;
        throw err;
      });
    let res;
    try {
      res = await answerCarryOver(
        plan,
        userId,
        taskId.data,
        questionId.data,
        b.value,
        read,
        sessionDeps.sessions,
      );
    } catch (err) {
      if (unreadable) return fail(reply, 503, "schedule.settings_unavailable");
      throw err;
    }
    if (res.ok) return { ok: true, data: { task: taskView(res.task) } };
    if (res.error === "not_in_plan") return fail(reply, 404, "schedule.task_not_in_plan");
    if (res.error === "invalid_answer") return fail(reply, 400, "schedule.invalid_request");
    return fail(reply, 409, "schedule.no_open_question");
  });

  const sessionDeps = { plan, sessions: deps.sessionStore ?? createMemorySessionStore() };

  /** Internal entry for the scheduler; safe to run any number of times. */
  const dayEndQueue = oneAtATime();
  const dayEnd = (at: Date) =>
    dayEndQueue(() =>
      runDayEndJob({ ...plan, now: () => at }, readJobSettings, {
        askExpiryMs: deps.carryOverAskExpiryMs,
        maxSessionDeferMs: deps.carryOverMaxSessionDeferMs,
        sessions: sessionDeps.sessions,
      }),
    );
  app.decorate("runDayEndJob", dayEnd);
  app.post("/jobs/day-end", async () => ({ ok: true, data: await dayEnd(now()) }));

  app.post("/tasks/check-in", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { taskId?: unknown; phase?: unknown };
    const taskId = IdSchema.safeParse(b.taskId);
    const phase = b.phase;
    if (!taskId.success || (phase !== "start" && phase !== "end"))
      return fail(reply, 400, "schedule.invalid_request");
    const res = await checkInOfflineTask(plan, userId, taskId.data, phase);
    if (res.ok) {
      const { userId: _u, ...checkIn } = res.checkIn;
      return {
        ok: true,
        data: {
          task: taskView(res.task),
          checkIn,
          messageKey: `schedule.offline.check_in_${phase}`,
        },
      };
    }
    if (res.error === "not_in_plan") return fail(reply, 404, "schedule.task_not_in_plan");
    if (res.error === "not_offline") return fail(reply, 409, "schedule.task_not_offline");
    return fail(
      reply,
      409,
      res.error === "subtasks_open" ? "schedule.task_subtasks_open" : "schedule.task_invalid_state",
    );
  });

  app.get("/tasks/check-ins", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const taskId = IdSchema.safeParse((req.query as { taskId?: string }).taskId);
    if (!taskId.success) return fail(reply, 400, "schedule.invalid_request");
    if (!plan.store.getTask(userId, taskId.data))
      return fail(reply, 404, "schedule.task_not_in_plan");
    const checkIns = plan.store.checkInsOf(userId, taskId.data).map(({ userId: _u, ...c }) => c);
    return { ok: true, data: { checkIns } };
  });

  /** One task of any day, for a screen that knows only its id (ADR 0161). */
  app.get("/tasks/:id", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const task = plan.store.getTask(userId, (req.params as { id: string }).id);
    if (!task) return fail(reply, 404, "schedule.task_not_in_plan");
    return { ok: true, data: { task: taskView(task) } };
  });

  const subtaskView = ({ userId: _userId, ...s }: PlanSubtask) => s;

  app.post("/tasks/subtasks", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const parsed = SubtaskSchema.pick({ taskId: true, title: true }).safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "schedule.invalid_request");
    if (!plan.store.getTask(userId, parsed.data.taskId))
      return fail(reply, 404, "schedule.task_not_in_plan");
    const subtask: PlanSubtask = { id: randomUUID(), userId, ...parsed.data, done: false };
    plan.store.addSubtask(subtask);
    return { ok: true, data: { subtask: subtaskView(subtask) } };
  });

  app.get("/tasks/subtasks", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const taskId = IdSchema.safeParse((req.query as { taskId?: string }).taskId);
    if (!taskId.success) return fail(reply, 400, "schedule.invalid_request");
    if (!plan.store.getTask(userId, taskId.data))
      return fail(reply, 404, "schedule.task_not_in_plan");
    return {
      ok: true,
      data: { subtasks: plan.store.subtasksOf(userId, taskId.data).map(subtaskView) },
    };
  });

  app.post("/subtasks/done", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const parsed = SubtaskSchema.pick({ done: true })
      .extend({ subtaskId: IdSchema })
      .safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "schedule.invalid_request");
    const subtask = plan.store.getSubtask(userId, parsed.data.subtaskId);
    if (!subtask) return fail(reply, 404, "schedule.subtask_not_found");
    subtask.done = parsed.data.done;
    return { ok: true, data: { subtask: subtaskView(subtask) } };
  });

  /** Daily checklist: the tasks of one day, in plan order. */
  app.get("/checklist", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const date = IsoDateSchema.safeParse((req.query as { date?: string }).date);
    if (!date.success) return fail(reply, 400, "schedule.invalid_request");
    return {
      ok: true,
      data: { date: date.data, tasks: plan.store.tasksOn(userId, date.data).map(taskView) },
    };
  });

  app.post("/weeks", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const day = IsoDateSchema.safeParse((req.body as { firstDay?: string } | null)?.firstDay);
    if (!day.success) return fail(reply, 400, "schedule.invalid_request");
    const created = createWeek(plan, userId, day.data);
    if ("error" in created) return fail(reply, 409, "schedule.week_not_aligned");
    const { closedAnnounced: _c, reviewAnnounced: _r, userId: _u, ...week } = created;
    return { ok: true, data: { week } };
  });
  app.post("/weeks/:id/approve", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    // Optional planned items travel on `week.planned` for budget (ADR 0013); not interpreted here.
    const items = WeekPlannedItemSchema.array()
      .optional()
      .safeParse((req.body as { plannedItems?: unknown } | null | undefined)?.plannedItems);
    if (!items.success) return fail(reply, 400, "schedule.invalid_request");
    const res = await approveWeek(plan, userId, (req.params as { id: string }).id, items.data);
    if (!res.ok) {
      return res.error === "not_found"
        ? fail(reply, 404, "schedule.week_not_found")
        : fail(
            reply,
            409,
            res.error === "already_approved"
              ? "schedule.week_already_approved"
              : "schedule.week_not_draft",
          );
    }
    const { closedAnnounced: _c, reviewAnnounced: _r, userId: _u, ...week } = res.week;
    return { ok: true, data: { week } };
  });
  const templates = new Map<string, WeekTemplate>();
  const templateApplied = new Set<string>();

  app.post("/templates", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const body = req.body as { name?: unknown; tasks?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || !Array.isArray(body?.tasks)) return fail(reply, 400, "schedule.invalid_request");
    const tasks: TemplateTask[] = [];
    for (const raw of body.tasks as Record<string, unknown>[]) {
      const { dayOffset, ...rest } = raw ?? {};
      const offset = dayOffset as number;
      const parsed = CreateTaskRequestSchema.omit({ day: true }).safeParse(rest);
      if (!Number.isInteger(offset) || offset < 0 || offset > 6 || !parsed.success) {
        return fail(reply, 400, "schedule.invalid_request");
      }
      const b = parsed.data;
      let minutes: number = SETTINGS["schedule.task_default_minutes"].default;
      if (b.estimatedMinutes === undefined) {
        const answer = (await readSettings(userId))["schedule.task_default_minutes"];
        if (typeof answer === "number" && Number.isInteger(answer) && answer > 0) minutes = answer;
      }
      tasks.push({
        dayOffset: offset,
        title: b.title,
        window: b.window ?? null,
        estimatedMinutes: b.estimatedMinutes ?? minutes,
        energyLevel: b.energyLevel ?? null,
        definitionOfDone: b.definitionOfDone ?? null,
        monitoringProfile: b.monitoringProfile,
        kind: b.kind,
        parentRecurrenceId: b.parentRecurrenceId ?? null,
      });
    }
    const template: WeekTemplate = { id: randomUUID(), userId, name, tasks };
    templates.set(template.id, template);
    const { userId: _u, ...view } = template;
    return { ok: true, data: { template: view } };
  });
  app.get("/templates", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const list = [...templates.values()]
      .filter((t) => t.userId === userId)
      .map(({ userId: _u, ...view }) => view);
    return { ok: true, data: { templates: list } };
  });

  const recurrences = new Map<string, StoredRecurrence>();
  app.post("/recurrences", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pattern = RecurrencePatternSchema.safeParse(body.pattern);
    const exceptions = IsoDateSchema.array().safeParse(body.exceptions ?? []);
    const parsedTask = CreateTaskRequestSchema.omit({
      day: true,
      parentRecurrenceId: true,
    }).safeParse(body.task);
    if (
      (body.calendar !== "solar" && body.calendar !== "lunar") ||
      !pattern.success ||
      !exceptions.success ||
      !parsedTask.success
    )
      return fail(reply, 400, "schedule.invalid_request");
    // The lunar pattern belongs to the lunar calendar only, and the other patterns to the solar one.
    if ((body.calendar === "lunar") !== (pattern.data.type === "lunar_day"))
      return fail(reply, 400, "schedule.invalid_request");
    const t = parsedTask.data;
    let minutes: number = SETTINGS["schedule.task_default_minutes"].default;
    if (t.estimatedMinutes === undefined) {
      const answer = (await readSettings(userId))["schedule.task_default_minutes"];
      if (typeof answer === "number" && Number.isInteger(answer) && answer > 0) minutes = answer;
    }
    const base = {
      id: randomUUID(),
      userId,
      exceptions: exceptions.data,
      task: {
        title: t.title,
        window: t.window ?? null,
        estimatedMinutes: t.estimatedMinutes ?? minutes,
        energyLevel: t.energyLevel ?? null,
        definitionOfDone: t.definitionOfDone ?? null,
        monitoringProfile: t.monitoringProfile,
        kind: t.kind,
      },
    };
    const stored: StoredRecurrence =
      pattern.data.type === "lunar_day"
        ? { ...base, calendar: "lunar", pattern: pattern.data }
        : { ...base, calendar: "solar", pattern: pattern.data };
    recurrences.set(stored.id, stored);
    const { userId: _u, ...view } = stored;
    return { ok: true, data: { recurrence: view } };
  });
  app.get("/recurrences", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const list = [...recurrences.values()]
      .filter((r) => r.userId === userId)
      .map(({ userId: _u, ...view }) => view);
    return { ok: true, data: { recurrences: list } };
  });

  /**
   * Planning step of a draft week: optionally copies a saved template once, then reports the
   * load so "overloaded" is visible before approval. Emits nothing; `week.planned` comes on approve.
   */
  app.post("/weeks/:id/plan", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const found = plan.store.getWeek(userId, (req.params as { id: string }).id);
    if (!found) return fail(reply, 404, "schedule.week_not_found");
    if (found.state !== "draft") return fail(reply, 409, "schedule.week_not_draft");
    // Compute every recurrence date first, so an unsupported lunar year changes nothing.
    try {
      for (const r of recurrences.values())
        if (r.userId === userId && r.calendar === "lunar")
          lunarOccurrences(r, found.firstDay, addDays(found.firstDay, 6));
    } catch (error) {
      if (error instanceof LunarRangeError) return fail(reply, 422, error.code);
      throw error;
    }
    const templateId = (req.body as { templateId?: unknown } | null)?.templateId;
    if (templateId !== undefined) {
      const template = typeof templateId === "string" ? templates.get(templateId) : undefined;
      if (!template || template.userId !== userId)
        return fail(reply, 404, "schedule.template_not_found");
      // Claim before copying so a concurrent call cannot duplicate the tasks.
      if (templateApplied.has(found.id))
        return fail(reply, 409, "schedule.template_already_applied");
      templateApplied.add(found.id);
      copyTemplateIntoWeek(plan.store, found, template, randomUUID);
    }
    const values = await readSettings(userId);
    const recurringTasks = materializeWeekRecurrences(
      plan.store,
      [...recurrences.values()],
      userId,
      found.firstDay,
      todayOf(now(), zoneSetting(values["calendar.time_zone"])),
      randomUUID,
    ).map(taskView);
    const load = computeWeekLoad(plan.store, found, values);
    const routines = planWeekRoutines(plan.store, found, values);
    const { closedAnnounced: _c, reviewAnnounced: _r, userId: _u, ...week } = found;
    return {
      ok: true,
      data: {
        week,
        recurringTasks,
        overloaded: load.overloaded || routines.routineOverloaded,
        overloadMinutes: load.overloadMinutes,
        routineOverloaded: routines.routineOverloaded,
        routineOverloadMinutes: routines.routineOverloadMinutes,
        routineBlocks: routines.blocks,
        plannedMinutes: load.plannedMinutes,
        availableMinutes: load.availableMinutes,
      },
    };
  });

  app.get("/weeks/current", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const found = plan.store.latestWeek(userId);
    if (!found) return fail(reply, 404, "schedule.week_not_found");
    const { closedAnnounced: _c, reviewAnnounced: _r, userId: _u, ...week } = found;
    return { ok: true, data: { week } };
  });

  /** Local today and the next week start, which is where a pending lowering lands. */
  const rowContext = async (userId: string): Promise<RowContext> => {
    const raw = await readSettings(userId);
    const zone = zoneSetting(raw["calendar.time_zone"]);
    const start = nextWeekStart(now(), raw);
    return {
      today: todayOf(now(), zone),
      effectiveFrom: start.toISOString(),
      effectiveDate: todayOf(start, zone),
    };
  };

  app.get("/timetable-rows", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    return { ok: true, data: { rows: timetableRows.list(userId, await rowContext(userId)) } };
  });

  const dayBlocksDeps = (): DayBlocksDeps => ({
    tasksOn: (u: string, d: string) => plan.store.tasksOn(u, d),
    sessionsOf: (u: string, taskId: string) =>
      sessionDeps.sessions.all().filter((s) => s.userId === u && s.taskId === taskId),
    leaves: (u: string) => leaveDeps.leaves.all(u),
    sessionMaxMinutes: deps.sessionMaxMinutes,
    routineStore,
    wakeStore: wakeDeps.store,
    customRoutines: (userId: string) => routineDefs.list(userId).filter((d) => d.kind === "custom"),
    ...(deps.outages ? { outages: deps.outages } : {}),
  });

  /** `late` only feeds the day outcome; it is not part of the block answered. */
  const withoutLate = <T extends { late?: boolean }>({ late: _late, ...block }: T) => block;

  app.get("/timetable-rows/day/:date", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const date = (req.params as { date: string }).date;
    if (!IsoDateSchema.safeParse(date).success) return fail(reply, 400, "schedule.invalid_request");
    return {
      ok: true,
      data: {
        date,
        dayOff: timetableRows.isDayOff(userId, date),
        blocks: buildDayBlocks(
          dayBlocksDeps(),
          userId,
          date,
          timetableRows.on(userId, date),
          await readForScreen(userId),
          now(),
        ).map(withoutLate),
      },
    };
  });

  const publishActionItems = async (userId: string, at: Date, read = readJobSettings) => {
    if (!deps.publishActionItems) return;
    const raw = await read(userId);
    const date = todayOf(at, zoneSetting(raw["calendar.time_zone"]));
    await timetablePersistence?.load(userId);
    const blocks = buildDayBlocks(
      dayBlocksDeps(),
      userId,
      date,
      timetableRows.on(userId, date),
      raw,
      at,
    );
    await deps.publishActionItems(
      userId,
      lateTaskItems(blocks, plan.store.tasksOn(userId, date), at),
    );
  };
  app.decorate("runActionItemJob", async (at: Date) => {
    // Tasks, not weeks: a task can exist without a week record.
    const users = [...new Set(plan.store.allTasks().map((t) => t.userId))];
    const failed: string[] = [];
    for (const userId of users) {
      try {
        await publishActionItems(userId, at, readForJob);
      } catch (err) {
        app.log.error({ err, userId }, "schedule action items not published");
        failed.push(userId);
      }
    }
    return { checked: users.length, failed };
  });
  // The stores a request may change, by the start of the route.
  const persisted = [
    { prefixes: ["/routines"], persistence: deps.routinePersistence },
    { prefixes: ["/timetable-rows", "/days-off"], persistence: timetablePersistence },
  ];
  const units = new WeakMap<object, RoutineUnit>();
  app.addHook("preHandler", async (req) => {
    const url = req.routeOptions.url;
    const match = persisted.find((p) => p.prefixes.some((prefix) => url?.startsWith(prefix)));
    const userId = match?.persistence ? userOf(req.headers) : undefined;
    if (userId) units.set(req, await match!.persistence!.begin(userId));
  });
  /** Routes that read or write the facts without reading the settings first. */
  app.addHook("preHandler", async (req) => {
    const userId = userOf(req.headers);
    const url = req.routeOptions.url;
    if (userId && url && /^\/(routines|sleep|wake)\b/.test(url))
      await deps.factPersistence?.load(userId);
  });
  // No success is answered before the changes of this request are durable.
  app.addHook("onSend", async (req, reply, payload) => {
    const unit = units.get(req);
    units.delete(req);
    if (unit && reply.statusCode >= 500) unit.discard();
    else await unit?.commit();
    const userId = userOf(req.headers);
    if (userId && reply.statusCode < 500) await deps.factPersistence?.flush(userId);
    return payload;
  });
  // A change to a task resolves or raises its item by the next read (spec 31, section 4).
  app.addHook("onSend", async (req, reply, payload) => {
    const userId = userOf(req.headers);
    if (userId && req.method === "POST" && req.url.startsWith("/tasks") && reply.statusCode < 300) {
      await publishActionItems(userId, now()).catch((err) =>
        app.log.error({ err, userId }, "schedule action items not published"),
      );
    }
    return payload;
  });

  /** Per-day outcome and blocks for a date range (week and month tabs, day strip). */
  app.get("/timetable-rows/days", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const q = DaysQuerySchema.safeParse(req.query);
    if (!q.success || q.data.from > q.data.to) return fail(reply, 400, "schedule.invalid_request");
    const { from, to } = q.data;
    const raw = await readForScreen(userId);
    const intSetting = (
      key: "schedule.days_range_max_days" | "monitor.late_start_grace_minutes",
    ) => {
      const v = raw[key];
      return typeof v === "number" && Number.isInteger(v) && v >= 0
        ? v
        : (SETTINGS[key].default as number);
    };
    const maxDays = Math.max(1, intSetting("schedule.days_range_max_days"));
    const grace = intSetting("monitor.late_start_grace_minutes");
    const DAY_MS = 86_400_000;
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
    if (span > maxDays) return fail(reply, 400, "schedule.invalid_request");
    const at = now();
    const days = Array.from({ length: span }, (_, i) => {
      const date = new Date(Date.parse(`${from}T00:00:00Z`) + i * DAY_MS)
        .toISOString()
        .slice(0, 10);
      const blocks = buildDayBlocks(
        dayBlocksDeps(),
        userId,
        date,
        timetableRows.on(userId, date),
        raw,
        at,
      );
      return {
        date,
        dayOff: timetableRows.isDayOff(userId, date),
        outcome: deriveDayOutcome(blocks, grace),
        blocks: blocks.map(withoutLate),
      };
    });
    return { ok: true, data: { from, to, days } };
  });

  app.get("/days-off", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    return { ok: true, data: { dates: timetableRows.daysOff(userId) } };
  });

  /** Days off are planned ahead: today and later only. */
  app.post("/days-off", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const body = DayOffRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, "schedule.invalid_request");
    if (body.data.date < (await rowContext(userId)).today)
      return fail(reply, 422, "schedule.day_off_past");
    timetableRows.addDayOff(userId, body.data.date);
    reply.code(201);
    return { ok: true, data: { dates: timetableRows.daysOff(userId) } };
  });

  app.delete("/days-off/:date", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const params = DayOffParamsSchema.safeParse(req.params);
    if (!params.success) return fail(reply, 400, "schedule.invalid_request");
    // A past day off is a fact the fault rules already used; it stays.
    if (params.data.date < (await rowContext(userId)).today)
      return fail(reply, 422, "schedule.day_off_past");
    if (!timetableRows.removeDayOff(userId, params.data.date))
      return fail(reply, 404, "schedule.day_off_not_found");
    return { ok: true, data: { dates: timetableRows.daysOff(userId) } };
  });

  /** Each row is saved on its own; a failed check answers 422 with the field of every problem. */
  const rowReply = (reply: { code(n: number): unknown }, res: SaveResult, okStatus: number) => {
    if (res.status === "saved") {
      reply.code(okStatus);
      return { ok: true, data: { row: res.row } };
    }
    if (res.status === "not_found") return fail(reply, 404, "schedule.row_not_found");
    if (res.status === "locked") return fail(reply, 409, "schedule.row_locked");
    reply.code(422);
    return { ok: false, error: { code: "schedule.row_invalid", details: res.problems } };
  };

  app.post("/timetable-rows", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    return rowReply(reply, timetableRows.create(userId, req.body, await rowContext(userId)), 201);
  });

  app.post("/timetable-rows/:id/open", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const row = timetableRows.open(
      userId,
      (req.params as { id: string }).id,
      await rowContext(userId),
    );
    if (!row) return fail(reply, 404, "schedule.row_not_found");
    return { ok: true, data: { row } };
  });

  app.post("/timetable-rows/:id/cancel-pending", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const row = timetableRows.cancelPending(
      userId,
      (req.params as { id: string }).id,
      await rowContext(userId),
    );
    if (!row) return fail(reply, 404, "schedule.no_pending_change");
    return { ok: true, data: { row } };
  });

  app.put("/timetable-rows/:id", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const id = (req.params as { id: string }).id;
    return rowReply(reply, timetableRows.save(userId, id, req.body, await rowContext(userId)), 200);
  });

  app.delete("/timetable-rows/:id", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const id = (req.params as { id: string }).id;
    const res = timetableRows.remove(userId, id, await rowContext(userId));
    if (res.status === "not_found") return fail(reply, 404, "schedule.row_not_found");
    if (res.status === "locked") return fail(reply, 409, "schedule.row_locked");
    return { ok: true, data: { row: res.row } };
  });

  app.get("/timetable-sheet", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const weekId = (req.query as { weekId?: unknown }).weekId;
    const found =
      typeof weekId === "string"
        ? plan.store.getWeek(userId, weekId)
        : plan.store.latestWeek(userId);
    if (!found) return fail(reply, 404, "schedule.week_not_found");
    const zone = zoneSetting((await readSettings(userId))["calendar.time_zone"]);
    return { ok: true, data: buildSheet(plan.store, found, todayOf(now(), zone)) };
  });

  app.post("/timetable-sheet/cells", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const parsed = CellEditRequestSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.sheet !== "timetable" || !parsed.data.entityId)
      return fail(reply, 400, "schedule.invalid_request");
    const zone = zoneSetting((await readSettings(userId))["calendar.time_zone"]);
    const res = applyCellEdit(
      plan.store,
      userId,
      parsed.data.entityId,
      parsed.data.field,
      parsed.data.value,
      todayOf(now(), zone),
    );
    if (res.status === "not_found") return fail(reply, 404, "schedule.task_not_in_plan");
    return { ok: true, data: res };
  });

  /** The start time is always the server time; the body only carries the task and length. */
  app.post("/sessions/start", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const parsed = parseStartSession(req.body);
    if (!parsed) return fail(reply, 400, "schedule.invalid_request");
    const maxMinutes = deps.sessionMaxMinutes ?? DEFAULT_SESSION_MAX_MINUTES;
    // The user's own pomodoro length is cut to the limit, so starting never fails on it.
    const pomodoro = resolvePomodoroSettings(await readSettings(userId), maxMinutes);
    if ((parsed.durationMinutes ?? 0) > maxMinutes)
      return fail(reply, 400, "schedule.invalid_request");
    const minutes = parsed.durationMinutes ?? pomodoro.workMinutes;
    const res = await startSession(sessionDeps, userId, parsed.taskId, minutes, pomodoro);
    if (res.ok) return { ok: true, data: { session: viewSession(res.session, now()) } };
    if (res.error === "not_in_plan") return fail(reply, 404, "schedule.task_not_in_plan");
    return fail(reply, 409, `schedule.session_${res.error}`);
  });
  /** "Finished early": ends the running block now; the remaining time is free and no fault arises. */
  app.post("/tasks/:id/finish-early", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const res = await finishEarly(sessionDeps, userId, (req.params as { id: string }).id);
    if (!res.ok) {
      if (res.error === "not_in_plan") return fail(reply, 404, "schedule.task_not_in_plan");
      return fail(reply, 409, `schedule.finish_early_${res.error}`);
    }
    return {
      ok: true,
      data: {
        task: taskView(res.task),
        session: res.session ? viewSession(res.session, now()) : null,
      },
    };
  });
  const leaveDeps = {
    plan,
    leaves: deps.leaveStore ?? createMemoryLeaveStore(),
    readSettings: readSettings as (userId: string) => Promise<Record<string, unknown>>,
  };
  plan.onLeave = (userId, taskId) => leaveDeps.leaves.all(userId).some((l) => l.taskId === taskId);
  /** Ask for leave: only before the block starts; monitored blocks count against the weekly limit. */
  app.post("/tasks/:id/leave", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const body = LeaveRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, "schedule.invalid_request");
    const res = await requestLeave(
      leaveDeps,
      userId,
      (req.params as { id: string }).id,
      body.data.reason,
    );
    if (res.ok) {
      const { userId: _u, ...leave } = res.leave;
      return {
        ok: true,
        data: { leave, task: taskView(plan.store.getTask(userId, res.leave.taskId)!) },
      };
    }
    if (res.error === "not_in_plan") return fail(reply, 404, "schedule.task_not_in_plan");
    if (res.error === "reason_required") return fail(reply, 400, "schedule.invalid_request");
    if (res.error === "limit_reached") {
      reply.code(409);
      return {
        ok: false,
        error: { code: "schedule.leave_limit_reached", details: { limit: res.limit } },
      };
    }
    return fail(reply, 409, `schedule.leave_${res.error}`);
  });
  /**
   * Reload path: the running session of a task, so the countdown resumes from the stored end.
   * None running is a normal answer, not an error (ADR 0131).
   */
  app.get("/sessions/active", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const taskId = (req.query as { taskId?: string }).taskId;
    const s = taskId ? sessionDeps.sessions.activeForTask(userId, taskId) : undefined;
    return { ok: true, data: { session: s ? viewSession(s, now()) : null } };
  });
  app.get("/sessions/:id", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const s = sessionDeps.sessions.get(userId, (req.params as { id: string }).id);
    if (!s) return fail(reply, 404, "schedule.session_not_found");
    return { ok: true, data: { session: viewSession(s, now()) } };
  });
  app.post("/sessions/:id/stop", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const body = StopSessionRequestSchema.safeParse(req.body ?? {});
    if (!body.success) return fail(reply, 400, "schedule.invalid_request");
    const res = await stopSession(
      sessionDeps,
      userId,
      (req.params as { id: string }).id,
      body.data.reason,
    );
    if (!res.ok) return fail(reply, 404, "schedule.session_not_found");
    return { ok: true, data: { session: viewSession(res.session, now()) } };
  });

  /** Entry for the scheduler and the dev-runner clock; `now` is a parameter. */
  app.decorate("runSessionJob", (at: Date) => runSessionJob(sessionDeps, at));

  const pauseReply = (reply: { code(n: number): unknown }, res: PauseResult) => {
    if (res.ok) return { ok: true, data: { session: viewSession(res.session, now()) } };
    if (res.error === "not_found") return fail(reply, 404, "schedule.session_not_found");
    const code = res.error === "invalid_state" ? "schedule.session_invalid_state" : res.error;
    return fail(reply, 409, code);
  };
  /** A user pause of the work clock, limited by the user's break settings. */
  app.post("/sessions/:id/pause", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const raw = await readSettings(userId);
    const zone = zoneSetting(raw["calendar.time_zone"]);
    const setting = (key: "monitor.breaks_per_day" | "monitor.break_max_minutes"): number => {
      const parsed = SETTINGS[key].schema.safeParse(raw[key]);
      return parsed.success ? parsed.data : SETTINGS[key].default;
    };
    const res = await pauseSession(sessionDeps, userId, (req.params as { id: string }).id, {
      perDay: setting("monitor.breaks_per_day"),
      maxMinutes: setting("monitor.break_max_minutes"),
      dayOf: (at) => todayOf(at, zone),
    });
    return pauseReply(reply, res);
  });
  app.post("/sessions/:id/resume", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const res = await resumeSession(sessionDeps, userId, (req.params as { id: string }).id);
    return pauseReply(reply, res);
  });
  /** A job is done when what it recorded is durable; a user still unsaved counts as failed. */
  const saved = async <T extends { failed: string[] }>(result: T): Promise<T> => {
    const unsaved = (await deps.factPersistence?.flushAll()) ?? [];
    return { ...result, failed: [...new Set([...result.failed, ...unsaved])] };
  };
  /** A waived fault is logged once per process; it is decided again on every tick. */
  const waivedLogged = new Set<string>();
  const outageDeps: OutageDeps = {
    ...(deps.outages ? { outages: deps.outages } : {}),
    ...(deps.observeStall ? { observeStall: deps.observeStall } : {}),
    onOutageWaiver: (userId, routine, date) => {
      const key = `${userId}|${routine}|${date}`;
      if (waivedLogged.has(key)) return;
      waivedLogged.add(key);
      app.log.info(
        { userId, routine, date, outcome: "waived_outage" },
        "routine fault not raised: platform outage",
      );
    },
  };
  const sleepDeps = {
    plan,
    store: deps.sleepStore ?? createMemorySleepStore(),
    activityRuns: new Map<string, ActivityRun>(),
    readSettings: readSettings as (userId: string) => Promise<Record<string, unknown>>,
    levelOf: (userId: string, raw: Record<string, unknown>, at: Date) => {
      const sleep = buildStarterRoutines(raw).find((r) => r.id === "sleep");
      return sleep ? effectiveLevel(routineStore, userId, sleep, at) : "off";
    },
  };
  const sleepQueue = oneAtATime();
  const jobSleepDeps = { ...sleepDeps, readSettings: readJobSettings };
  const sleepRunDeps = { ...sleepDeps, readSettings: readForJob };
  const sleepJob = (at: Date) => sleepQueue(async () => saved(await runSleepJob(sleepRunDeps, at)));
  app.decorate("runSleepJob", sleepJob);
  app.post("/jobs/sleep", async () => ({ ok: true, data: await sleepJob(now()) }));
  /** Web activity report; after bedtime it sets the soft `late_night` label and sends one reminder. */
  app.post("/sleep/activity", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const atRaw = (req.body as { at?: string } | null)?.at;
    const at = atRaw ? new Date(atRaw) : now();
    if (Number.isNaN(at.getTime())) return fail(reply, 400, "schedule.invalid_request");
    const data = await sleepQueue(async () => {
      // Activity is not judged on default settings.
      const readable = await readJobSettings(userId).then(
        () => true,
        () => false,
      );
      if (!readable) return { labelled: false, label: null, quickReasons: [] };
      return recordWebActivity(jobSleepDeps, userId, at);
    });
    return { ok: true, data };
  });
  app.get("/sleep/night", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const date = IsoDateSchema.safeParse((req.query as { date?: string }).date);
    if (!date.success) return fail(reply, 400, "schedule.invalid_request");
    const night = sleepDeps.store.get(userId, date.data);
    if (!night) return fail(reply, 404, "schedule.night_not_found");
    const { userId: _u, ...view } = night;
    return { ok: true, data: { night: view } };
  });
  const routineDeps = {
    plan,
    store: routineStore,
    sessions: sessionDeps.sessions,
    customRoutines: (userId: string) => routineDefs.list(userId).filter((d) => d.kind === "custom"),
    ...(deps.menuSource ? { menuSource: deps.menuSource } : {}),
    ...(deps.checkinsHeldSince ? { checkinsHeldSince: deps.checkinsHeldSince } : {}),
    ...(deps.repliesDrained ? { repliesDrained: deps.repliesDrained } : {}),
    ...outageDeps,
    readSettings: readSettings as (userId: string) => Promise<Record<string, unknown>>,
  };
  const jobRoutineDeps = { ...routineDeps, readSettings: readJobSettings };
  const taperDeps = {
    ...jobRoutineDeps,
    habits: deps.habitStore ?? createMemoryHabitStore(),
    ...(deps.taperAskExpiryMs ? { askExpiryMs: deps.taperAskExpiryMs } : {}),
  };
  const weekQueue = oneAtATime();
  const taperingReview = (at: Date) =>
    weekQueue(async () => saved(await runTaperingReview(taperDeps, at)));
  app.decorate("runTaperingReview", taperingReview);
  /** Records whether a routine was kept regularly on one local day (check-in sources feed it). */
  app.post("/routines/habit-days", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { routineId?: unknown; date?: unknown; regular?: unknown };
    const date = IsoDateSchema.safeParse(b.date);
    if (
      typeof b.routineId !== "string" ||
      !/^[a-z][a-z0-9_]{0,39}$/.test(b.routineId) ||
      !date.success ||
      typeof b.regular !== "boolean"
    ) {
      return fail(reply, 400, "schedule.invalid_request");
    }
    taperDeps.habits.recordDay(userId, b.routineId, date.data, b.regular);
    return { ok: true, data: { recorded: true } };
  });
  const routineQueue = oneAtATime();
  const routineRunDeps = { ...jobRoutineDeps, readSettings: readForJob };
  const runRoutines = (at: Date) =>
    routineQueue(async () => {
      const reminders = await runRoutineReminderJob(routineRunDeps, at);
      const missed = await runMissedCheckinsJob(routineRunDeps, at);
      return saved({ ...reminders, failed: [...new Set([...reminders.failed, ...missed.failed])] });
    });
  app.decorate("runRoutineJob", runRoutines);
  /** Answers whose check-in is not saved yet, by question: the redelivery sends them. */
  const unsentReplies = new Map<string, CheckinReply>();
  app.decorate("onReplyReceived", async (event: EventEnvelope) => {
    // The subject carries the replies of every service; only a check-in is ours to save.
    if (event.type !== "notify.reply_received") return;
    const { userId } = event;
    const { sourceService, kind, questionId } = (event as EventEnvelope<"notify.reply_received">)
      .payload;
    if (!userId || sourceService !== "schedule") return;
    if (kind === "carry_over") return onCarryOverReply(userId, event);
    if (kind !== "routine_checkin") return;
    // A quick reason of the late-night reminder: kept on the night, with no answer back.
    if (isLateNightQuestionId(questionId)) {
      const { value } = (event as EventEnvelope<"notify.reply_received">).payload;
      // The tap may be the first thing heard of this user since a restart.
      await deps.factPersistence?.load(userId);
      await sleepQueue(async () =>
        recordLateNightReason(sleepDeps.store, userId, questionId, value),
      );
      await deps.factPersistence?.flush(userId);
      return;
    }
    const answer = await routineQueue(() =>
      answerMealCheckin(routineDeps, jobRoutineDeps, event, now()),
    );
    if (answer) unsentReplies.set(questionId, answer);
    // The event is acknowledged only once its check-in is durable, also on a redelivery.
    await deps.factPersistence?.flush(userId);
    const reply = unsentReplies.get(questionId);
    if (!reply) return;
    unsentReplies.delete(questionId);
    // Not awaited: a slow chat send must not stall check-in jobs or the taps behind (#1716).
    // The check-in is saved whether or not the answer gets through.
    void deps
      .sendCheckinReply?.(userId, reply.id, reply.message)
      .catch((err: unknown) => app.log.warn({ err }, "could not answer a check-in button"));
  });
  /** In the day-end queue, so the job cannot apply the question while the answer does. */
  const onCarryOverReply = async (userId: string, event: EventEnvelope) => {
    const reply = (event as EventEnvelope<"notify.reply_received">).payload;
    const task = await dayEndQueue(() =>
      applyCarryOverReply({ ...plan, now }, userId, reply, readJobSettings, {
        maxSessionDeferMs: deps.carryOverMaxSessionDeferMs,
        sessions: sessionDeps.sessions,
      }),
    );
    const message: MessageRef = task
      ? { key: "schedule.carry_over.answer.applied", params: { title: task.title } }
      : { key: "schedule.carry_over.answer.not_applied", params: {} };
    // One id per question: a redelivered answer is not reported a second time.
    void deps
      .sendCheckinReply?.(userId, `carry-reply-${reply.questionId}`, message)
      .catch((err: unknown) => app.log.warn({ err }, "could not answer a carry-over reply"));
  };
  app.post("/jobs/routines", async () => ({ ok: true, data: await runRoutines(now()) }));
  /** The button check-in of a routine; the server time is the hard fact. */
  app.post("/routines/checkins", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { routineId?: unknown };
    if (typeof b.routineId !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(b.routineId)) {
      return fail(reply, 400, "schedule.invalid_request");
    }
    // The time of the press, not of the turn in the queue.
    const at = now();
    const routineId = b.routineId;
    try {
      return {
        ok: true,
        data: await routineQueue(() =>
          recordRoutineCheckin(routineDeps, userId, routineId, at, jobRoutineDeps),
        ),
      };
    } catch {
      return fail(reply, 503, "schedule.publish_failed");
    }
  });
  /** notify reports a tap on the I-am-up button of the wake message sent for `day`. */
  app.post("/wake/up", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { day?: unknown; sentAt?: unknown };
    const day = IsoDateSchema.safeParse(b.day);
    const sentAt = IsoDateTimeSchema.optional().safeParse(b.sentAt);
    if (!day.success || !sentAt.success) return fail(reply, 400, "schedule.invalid_request");
    // When the tap reached notify, not when it got here (#1467). Trusted because the gateway
    // blocks this route; never later than our own clock.
    const received = now();
    const at = sentAt.data
      ? new Date(Math.min(Date.parse(sentAt.data), received.getTime()))
      : received;
    // The reply goes out after the queue is free: a slow chat send must not stall check-in jobs
    // and the taps behind (#1716).
    const replies: MessageRef[] = [];
    let data: { recorded: boolean };
    try {
      data = await routineQueue(() =>
        pressWakeButton(
          {
            ...routineDeps,
            sendReply: async (_userId, message) => void replies.push(message),
            judge: jobRoutineDeps,
          },
          userId,
          day.data,
          at,
        ),
      );
    } catch {
      return fail(reply, 503, "schedule.publish_failed");
    }
    // The check-in is saved whether or not the chat takes the answer.
    for (const message of replies) {
      await deps
        .sendReply?.(userId, message)
        .catch((err: unknown) => app.log.warn({ err }, "could not answer the wake button"));
    }
    return { ok: true, data };
  });
  /** Cancels a pending lowering from `commit`. */
  app.delete("/routines/level-changes/:routineId", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const { routineId } = req.params as { routineId: string };
    if (!cancelRoutineLevelChange(routineDeps, userId, routineId, now())) {
      return fail(reply, 404, "schedule.no_pending_change");
    }
    const held = routineDefs.get(userId, routineId);
    if (held?.deleteFrom) routineDefs.put({ ...held, deleteFrom: undefined });
    return { ok: true, data: { cancelled: true } };
  });
  /** Hard facts behind the week strip marks; the stores exist by the time a request runs. */
  const weekFacts = () => ({
    routineStore: routineDeps.store,
    wakeStore: wakeDeps.store,
    sleepStore: sleepDeps.store,
    ...(deps.outages ? { outages: deps.outages } : {}),
    ...(deps.checkinsHeldSince ? { checkinsHeldSince: deps.checkinsHeldSince } : {}),
  });
  /**
   * The routines of a user, seeding them from the settings on the first read. A settings value
   * cannot commit the photo wake-up without the consent: that starter is then seeded at the
   * default level, and raising it goes through the consent check. Returns null when the consent
   * cannot be read; nothing is stored, so a later read seeds again.
   */
  const routinesOf = async (
    userId: string,
    raw: Record<string, unknown>,
  ): Promise<RoutineDef[] | null> => {
    let seed = raw;
    if (deps.hasWakePhotoConsent && routineDefs.list(userId).length === 0) {
      const wake = seedRoutineDefs(userId, raw, now()).find((d) => d.id === "wake");
      if (wake?.level === "commit" && wake.commit.method === "photo_challenge") {
        try {
          if (!(await deps.hasWakePhotoConsent(userId))) {
            seed = { ...raw, "routine.wake.level": SETTINGS["routine.wake.level"].default };
          }
        } catch {
          return null;
        }
      }
    }
    // Recorded by the settings read that produced `raw`.
    const seen = routineStore.getFirstSeen(userId);
    const at = seen ? new Date(seen) : firstSightOf(userId, raw);
    return ensureRoutineDefs(routineDefs, userId, seed, at);
  };
  /** Routines with the level in force at `at` (default now); starters are seeded on first read. */
  app.get("/routines", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const atRaw = (req.query as { at?: string }).at;
    const at = atRaw ? new Date(atRaw) : now();
    if (Number.isNaN(at.getTime())) return fail(reply, 400, "schedule.invalid_request");
    const raw = await routineDeps.readSettings(userId);
    const stored = await routinesOf(userId, raw);
    if (!stored) return fail(reply, 503, "schedule.consent_unavailable");
    const defs = purgeDeleted(userId, stored, at);
    const routines = orderRoutines(defs).map((d) =>
      routineView(routineDeps.store, d, raw, at, weekFacts()),
    );
    return { ok: true, data: { today: localDate(at, raw), routines } };
  });
  /**
   * The routines still shown at `at`. A deleted own routine leaves the store only once its last
   * occurrence can no longer be judged.
   */
  const purgeDeleted = (userId: string, defs: RoutineDef[], at: Date): RoutineDef[] =>
    defs.filter((d) => {
      if (!isDeleted(d, at)) return true;
      if (!isStarter(d) && isDeleted(d, new Date(at.getTime() - DELETED_KEPT_MS))) {
        routineDefs.remove(userId, d.id);
        routineDeps.store.deleteChange(userId, d.id);
      }
      return false;
    });
  /**
   * A committed wake-up with the photo method needs the `wake_photo` consent (spec 40 section 3).
   * Sends the refusal and returns it, or returns undefined when the change may go on.
   */
  const refuseWithoutWakeConsent = async (userId: string, reply: { code(n: number): unknown }) => {
    if (!deps.hasWakePhotoConsent) return undefined;
    let granted: boolean;
    try {
      granted = await deps.hasWakePhotoConsent(userId);
    } catch {
      return fail(reply, 503, "schedule.consent_unavailable");
    }
    return granted ? undefined : fail(reply, 409, "schedule.wake_photo_consent_required");
  };
  app.post("/routines", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const body = CreateRoutineRequestSchema.safeParse(req.body ?? {});
    if (!body.success) return fail(reply, 400, "schedule.invalid_request");
    const at = now();
    const raw = await routineDeps.readSettings(userId);
    if (!(await routinesOf(userId, raw))) {
      return fail(reply, 503, "schedule.consent_unavailable");
    }
    const c = resolveCommitSettings(raw, "custom");
    const created: RoutineDef = {
      userId,
      id: newCustomRoutineId(),
      kind: "custom",
      name: body.data.name,
      time: body.data.time,
      leadMinutes: 0,
      level: body.data.level,
      commit: { method: c.method, graceMinutes: c.graceMinutes, faultWeight: c.weight },
    };
    const def = stampLevelStart(
      created,
      { from: "off", to: created.level, effectiveFrom: at.toISOString() },
      at,
      weekStartAt(at, raw),
    );
    routineDefs.put(def);
    return {
      ok: true,
      data: { routine: routineView(routineDeps.store, def, raw, at, weekFacts()) },
    };
  });
  app.put("/routines/:id", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const { id } = req.params as { id: string };
    const body = UpdateRoutineRequestSchema.safeParse(req.body ?? {});
    if (!body.success) return fail(reply, 400, "schedule.invalid_request");
    const at = now();
    const raw = await routineDeps.readSettings(userId);
    const stored = await routinesOf(userId, raw);
    if (!stored) return fail(reply, 503, "schedule.consent_unavailable");
    const defs = purgeDeleted(userId, stored, at);
    const def = defs.find((d) => d.id === id);
    if (!def) return fail(reply, 404, "schedule.routine_not_found");
    const { name, time, leadMinutes, commit } = body.data;
    // A change to a method that cannot be judged is refused; a stored value is left as is.
    if (
      commit?.method !== undefined &&
      commit.method !== def.commit.method &&
      !isJudgedMethod(def.id, commit.method)
    ) {
      return fail(reply, 400, "schedule.method_not_allowed");
    }
    // Checked before anything is changed: switching a committed wake-up to the photo method.
    if (
      def.id === "wake" &&
      commit?.method === "photo_challenge" &&
      def.commit.method !== "photo_challenge" &&
      effectiveLevel(routineDeps.store, userId, def, at) === "commit"
    ) {
      const refusal = await refuseWithoutWakeConsent(userId, reply);
      if (refusal) return refusal;
    }
    const before = { ...def };
    if (name !== undefined) def.name = name;
    if (time !== undefined) {
      if (def.window) {
        const w = shiftWindow(def.window, time);
        if (!w) return fail(reply, 400, "schedule.invalid_request");
        def.window = w;
      }
      def.time = time;
    }
    if (leadMinutes !== undefined) def.leadMinutes = leadMinutes;
    if (commit) {
      def.commit = {
        method: commit.method ?? def.commit.method,
        graceMinutes: commit.graceMinutes ?? def.commit.graceMinutes,
        faultWeight: commit.faultWeight ?? def.commit.faultWeight,
      };
    }
    // At `commit`, whatever the edit loosens waits for the next week.
    const saved =
      effectiveLevel(routineDeps.store, userId, def, at) === "commit"
        ? holdLoosening(before, def, at, nextWeekStart(at, raw), raw)
        : def;
    routineDefs.put(saved);
    const fresh = await routineDeps.readSettings(userId);
    if (saved.time !== before.time) {
      followMovedTime(routineDeps.store, userId, saved, fresh, at);
    }
    return {
      ok: true,
      data: { routine: routineView(routineDeps.store, saved, fresh, at, weekFacts()) },
    };
  });
  /**
   * A routine below `commit` goes at once; a committed one stays until next week (lowering
   * rule). Starters are only hidden, so they are not seeded again.
   */
  app.delete("/routines/:id", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const { id } = req.params as { id: string };
    const at = now();
    const raw = await routineDeps.readSettings(userId);
    const stored = await routinesOf(userId, raw);
    if (!stored) return fail(reply, 503, "schedule.consent_unavailable");
    const defs = purgeDeleted(userId, stored, at);
    const def = defs.find((d) => d.id === id);
    if (!def) return fail(reply, 404, "schedule.routine_not_found");
    const level = effectiveLevel(routineDeps.store, userId, def, at);
    if (level !== "commit") {
      if (isStarter(def)) routineDefs.put({ ...def, deleteFrom: at.toISOString() });
      else routineDefs.remove(userId, id);
      routineDeps.store.deleteChange(userId, id);
      return { ok: true, data: { deleted: true, pendingChange: null } };
    }
    try {
      const change = await changeRoutineLevel(
        routineDeps,
        userId,
        { routineId: id, from: "commit", to: "off", deletion: true },
        at,
      );
      routineDefs.put({ ...def, deleteFrom: change.effectiveFrom });
      return {
        ok: true,
        data: { deleted: false, pendingChange: { to: "off", effectiveFrom: change.effectiveFrom } },
      };
    } catch {
      return fail(reply, 503, "schedule.publish_failed");
    }
  });
  /** Saves a level; lowering from `commit` waits for next week. `from` is validated only. */
  app.post("/routines/level-changes", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { routineId?: unknown; from?: unknown; to?: unknown };
    const from = RoutineLevelSchema.safeParse(b.from);
    const to = RoutineLevelSchema.safeParse(b.to);
    if (
      typeof b.routineId !== "string" ||
      !/^[a-z][a-z0-9_]{0,39}$/.test(b.routineId) ||
      !from.success ||
      !to.success
    ) {
      return fail(reply, 400, "schedule.invalid_request");
    }
    const raw = await routineDeps.readSettings(userId);
    if (!(await routinesOf(userId, raw))) {
      return fail(reply, 503, "schedule.consent_unavailable");
    }
    const held = routineDefs.get(userId, b.routineId);
    const at = now();
    if (!held || isDeleted(held, at)) return fail(reply, 404, "schedule.routine_not_found");
    // The level in force here, not the client's `from`: a stale page must not turn a lowering
    // from `commit` into an immediate one.
    const inForce = effectiveLevel(routineDeps.store, userId, held, at);
    // No new commitment that can never be judged; a routine already at `commit` stays as it is.
    if (to.data === "commit" && inForce !== "commit") {
      if (!isJudgedMethod(held.id, held.commit.method)) {
        return fail(reply, 400, "schedule.method_not_allowed");
      }
    }
    if (held.id === "wake" && to.data === "commit" && held.commit.method === "photo_challenge") {
      const refusal = await refuseWithoutWakeConsent(userId, reply);
      if (refusal) return refusal;
    }
    try {
      const change = await changeRoutineLevel(
        routineDeps,
        userId,
        {
          routineId: held.id,
          from: inForce,
          to: to.data,
        },
        at,
      );
      // Choosing a level other than `off` withdraws a pending deletion.
      const { deleteFrom, ...kept } = held;
      const saved = {
        ...kept,
        ...(deleteFrom && to.data === "off" ? { deleteFrom } : {}),
        level: to.data,
      };
      routineDefs.put(stampLevelStart(saved, change, at, weekStartAt(at, raw)));
      return { ok: true, data: { change } };
    } catch {
      return fail(reply, 503, "schedule.publish_failed");
    }
  });
  const wakeDeps: WakeDeps = {
    plan,
    store: deps.wakeStore ?? createMemoryWakeStore(),
    readSettings: readSettings as WakeDeps["readSettings"],
    generateChallenge: deps.generateWakeChallenge ?? fakeChallengeGenerator,
    sendPhotoRequest: deps.sendPhotoRequest ?? (async () => undefined),
    delivers: deps.sendPhotoRequest !== undefined,
    sendReply: deps.sendReply ?? (async () => undefined),
    ...(deps.hasWakePhotoConsent ? { hasConsent: deps.hasWakePhotoConsent } : {}),
    ...(deps.sendWakeMessage ? { sendWakeMessage: deps.sendWakeMessage } : {}),
    routineStore,
    ...outageDeps,
    levelOf: (userId, raw, at) => {
      const wake = buildStarterRoutines(raw).find((r) => r.id === "wake");
      return wake ? effectiveLevel(routineStore, userId, wake, at) : "off";
    },
  };
  const wakeQueue = oneAtATime();
  const jobWakeDeps = { ...wakeDeps, readSettings: readForJob as WakeDeps["readSettings"] };
  const wakeJob = (at: Date) =>
    wakeQueue(async () => {
      await applyHeldGrades();
      return saved(await runWakeJob(jobWakeDeps, at));
    });
  app.decorate(
    "sendsWakePhotoRequests",
    deps.sendPhotoRequest !== undefined || deps.sendWakeMessage !== undefined,
  );
  app.decorate("runWakeJob", wakeJob);
  app.post("/jobs/wake", async () => ({ ok: true, data: await wakeJob(now()) }));
  /** Today's recorded wake for the web card (MW-163). */
  app.get("/wake/today", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    return { ok: true, data: { wake: await viewWakeToday(wakeDeps, userId, now()) } };
  });
  /** notify reports a photo (metadata only, never the image) before handing it to ai. */
  app.post("/wake/photos", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { challengeId?: unknown; sentAt?: unknown };
    const id = IdSchema.safeParse(b.challengeId);
    const sentAt = IsoDateTimeSchema.safeParse(b.sentAt);
    if (!id.success || !sentAt.success) return fail(reply, 400, "schedule.invalid_request");
    const res = await receiveWakePhoto(wakeDeps, userId, id.data, new Date(sentAt.data));
    if (res.ok)
      return { ok: true, data: { accepted: res.accepted, challengeKey: res.challengeKey } };
    return res.error === "not_found"
      ? fail(reply, 404, "schedule.challenge_not_found")
      : fail(reply, 409, "schedule.challenge_graded");
  });
  /** notify could not hand the photo to ai (service only, the gateway blocks it). */
  app.post("/wake/photos/failed", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { challengeId?: unknown; sentAt?: unknown };
    const id = IdSchema.safeParse(b.challengeId);
    const sentAt = IsoDateTimeSchema.optional().safeParse(b.sentAt);
    if (!id.success || !sentAt.success) return fail(reply, 400, "schedule.invalid_request");
    const lost = sentAt.data ? new Date(sentAt.data) : undefined;
    // In turn with the grade, so a release never writes over one, and with the missed check-ins,
    // so it sees the fault of a button that is just going out.
    // The reply goes out after both queues are free: a slow chat call must not stall the missed
    // check-ins and the button taps (#1682).
    const replies: MessageRef[] = [];
    const held: WakeDeps = {
      ...wakeDeps,
      sendReply: async (_userId, message) => void replies.push(message),
    };
    const res = await wakeQueue(() =>
      routineQueue(() => releaseWakePhoto(held, userId, id.data, lost)),
    );
    for (const message of replies) await wakeDeps.sendReply(userId, message);
    return res.ok
      ? { ok: true, data: { released: res.released } }
      : fail(reply, 404, "schedule.challenge_not_found");
  });
  /** The photo will not be checked, and not by our failure (service only, the gateway blocks it). */
  app.post("/wake/photos/refused", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as { challengeId?: unknown; reason?: unknown; sentAt?: unknown };
    const id = IdSchema.safeParse(b.challengeId);
    const reason = b.reason;
    const oversize = reason === "photo_too_large";
    const sentAt = IsoDateTimeSchema.safeParse(b.sentAt);
    const known =
      reason === "consent_required" || reason === "key_unusable" || reason === "limit_reached";
    if (!id.success || !(known || (oversize && sentAt.success))) {
      return fail(reply, 400, "schedule.invalid_request");
    }
    const res = await wakeQueue(async () =>
      known
        ? refuseWakePhoto(wakeDeps, userId, id.data, reason)
        : dropOversizeWakePhoto(wakeDeps, userId, id.data, new Date(sentAt.data as string)),
    );
    return res.ok
      ? { ok: true, data: { recorded: res.recorded } }
      : fail(reply, 404, "schedule.challenge_not_found");
  });
  type PhotoGraded = EventPayload<"ai.photo_graded">;
  /**
   * A grade is judged on the settings read here and on no others; `undefined` means they cannot
   * be read and nothing was changed.
   */
  const applyGrade = async (userId: string, p: PhotoGraded) => {
    await deps.factPersistence?.load(userId);
    const raw = await readJobSettings(userId).catch(() => undefined);
    if (!raw) return undefined;
    const graded = { ...wakeDeps, readSettings: async () => raw };
    const result = await applyPhotoGrade(graded, p.challengeId, p.grade, p.gradedAt);
    await deps.factPersistence?.flush(userId);
    return result;
  };
  /**
   * Grades from the bus wait here while identity is unreachable, as the bus does not send them
   * again. In memory: one lost in a restart leaves its challenge waiting, which makes no fault
   * for a photo sent in time.
   */
  const heldGrades: Array<{ userId: string; payload: PhotoGraded }> = [];
  const applyHeldGrades = async () => {
    const blocked = new Set<string>();
    for (const held of [...heldGrades]) {
      // Grades of one user stay in their order of arrival.
      if (blocked.has(held.userId)) continue;
      try {
        if ((await applyGrade(held.userId, held.payload)) !== undefined) {
          heldGrades.splice(heldGrades.indexOf(held), 1);
          continue;
        }
      } catch (err) {
        app.log.error({ err, userId: held.userId }, "held photo grade not applied");
      }
      blocked.add(held.userId);
    }
  };
  // In turn with the wake job: both decide `wake_late`, which one wake-up raises once.
  const gradePhoto = (userId: string, p: PhotoGraded) =>
    wakeQueue(async () => {
      await applyHeldGrades();
      return applyGrade(userId, p);
    });
  /** Internal entry for the bus bridge: `ai.photo_graded`. */
  app.decorate("onPhotoGraded", async (event: EventEnvelope) => {
    const { userId, payload } = event as EventEnvelope<"ai.photo_graded">;
    if ((await gradePhoto(userId, payload)) === undefined) heldGrades.push({ userId, payload });
  });
  app.post("/events/photo-graded", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "ai.photo_graded") {
      return fail(reply, 400, "schedule.invalid_event");
    }
    const { userId, payload } = parsed.data as EventEnvelope<"ai.photo_graded">;
    const result = await gradePhoto(userId, payload);
    // An error answer makes the caller send it again.
    if (result === undefined) throw new Error("schedule.settings_unavailable");
    return { ok: true, data: { result } };
  });
  app.post("/jobs/session-end", async () => ({
    ok: true,
    data: await runSessionJob(sessionDeps, now()),
  }));

  const closeWeeks = async (at: Date) => {
    // week.closed first; the review only follows weeks whose week.closed was announced.
    const atPlan = { ...plan, now: () => at };
    const boundary = await runWeekBoundary(atPlan);
    const review = await runReviewJob(atPlan, readJobSettings);
    return { boundary, review };
  };
  /** Users reviewed by the scheduled run whose tapering review has not succeeded yet. */
  const taperDue = new Set<string>();
  app.decorate("runWeekBoundaryJob", (at: Date) =>
    weekQueue(async () => {
      const { boundary, review } = await closeWeeks(at);
      for (const week of plan.store.allWeeks()) {
        if (review.ready.includes(week.id)) taperDue.add(week.userId);
      }
      const failed = [...boundary.failed, ...review.failed];
      for (const userId of taperDue) {
        try {
          await runTaperingReviewForUser(taperDeps, userId, at);
          taperDue.delete(userId);
        } catch {
          failed.push(userId);
        }
      }
      return saved({ closed: boundary.closed, reviewed: review.ready, failed });
    }),
  );
  /** Internal entry for the scheduler; safe to run any number of times. */
  app.post("/jobs/week-boundary", () =>
    weekQueue(async () => {
      const at = now();
      const { boundary, review } = await closeWeeks(at);
      const taper = await saved(await runTaperingReview(taperDeps, at));
      return {
        ok: true,
        data: {
          ...boundary,
          reviewed: review.ready,
          reviewFailed: review.failed,
          taperProposed: taper.proposed,
        },
      };
    }),
  );

  /** Internal entry for the bus bridge: `fault.recorded`, `fault.final`, `overspend.detected`. */
  app.post("/events/ledger", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success) return fail(reply, 400, "schedule.invalid_event");
    const recorded = recordLedgerEvent(ledgers, parsed.data);
    // A fault that arrives after its period was activated is waived on arrival.
    if (parsed.data.type === "fault.recorded") waiveInPeriods(parsed.data.userId);
    return { ok: true, data: { recorded } };
  });

  const periodView = ({ userId, endedAnnounced: _e, ...p }: SpecialModePeriod) => ({
    ...p,
    waivedFaults: [...specialWaivers]
      .filter(([k, id]) => id === p.id && k.startsWith(`${userId}:`))
      .map(([k]) => ({ faultId: k.slice(userId.length + 1), reason: "special_mode" as const })),
  });

  /** Activates sick, travel or holiday mode for whole local days (spec 20 section 6). */
  app.post("/special-modes", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const b = (req.body ?? {}) as Record<string, unknown>;
    const kind = SpecialModeKindSchema.safeParse(b.kind);
    const fromDay = IsoDateSchema.safeParse(b.fromDay);
    const toDay = IsoDateSchema.safeParse(b.toDay);
    const reasonOk =
      b.reason === undefined || (typeof b.reason === "string" && b.reason.length <= 500);
    if (!kind.success || !fromDay.success || !toDay.success || !reasonOk) {
      return fail(reply, 400, "schedule.invalid_request");
    }
    const parsed = {
      data: {
        kind: kind.data,
        fromDay: fromDay.data,
        toDay: toDay.data,
        reason: b.reason as string | undefined,
      },
    };
    const settings = resolveSpecialModeSettings(await readSettings(userId));
    const planned = planPeriod({
      ...parsed.data,
      now: now(),
      settings,
      cycleFirstDays: ledgers.cycleFirstDays(userId),
      existing: periods.filter((p) => p.userId === userId),
    });
    if (!planned.ok)
      return fail(reply, planned.code.endsWith("invalid_range") ? 400 : 409, planned.code);
    const period: SpecialModePeriod = {
      ...planned.period,
      id: newPeriodId(),
      userId,
      endedAnnounced: false,
    };
    await (deps.publish ?? (() => undefined))(startedEvent(period));
    periods.push(period);
    waiveInPeriods(userId);
    reply.code(201);
    return { ok: true, data: { period: periodView(period) } };
  });

  app.get("/special-modes", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    return {
      ok: true,
      data: { periods: periods.filter((p) => p.userId === userId).map(periodView) },
    };
  });

  /** Announces `special_mode.ended` once for every period whose window passed. */
  const endSpecialModes = async (at: Date) => {
    const ended: string[] = [];
    const failed: string[] = [];
    for (const p of periods) {
      if (p.endedAnnounced || Date.parse(p.to) > at.getTime()) continue;
      p.endedAnnounced = true;
      try {
        await (deps.publish ?? (() => undefined))(endedEvent(p, at));
        ended.push(p.id);
      } catch {
        p.endedAnnounced = false;
        failed.push(p.id);
      }
    }
    return { ended, failed };
  };
  app.decorate("runSpecialModesJob", endSpecialModes);
  app.post("/jobs/special-modes", async () => ({ ok: true, data: await endSpecialModes(now()) }));

  app.get("/weeks/:id/review", async (req, reply) => {
    const userId = userOf(req.headers);
    if (!userId) return fail(reply, 401, "schedule.unauthenticated");
    const week = plan.store.getWeek(userId, (req.params as { id: string }).id);
    if (!week) return fail(reply, 404, "schedule.week_not_found");
    const settings = await readSettings(userId);
    const raw = settings["fault.week_scale_max"];
    const lateGrace = settings["monitor.late_start_grace_minutes"];
    const scaleMax = Number.isInteger(raw) && (raw as number) > 0 ? (raw as number) : undefined;
    return {
      ok: true,
      data: {
        review: buildReview(
          plan.store,
          ledgers,
          week,
          sessionDeps.sessions,
          deps.reviewOverrun,
          scaleMax,
          {
            now: now(),
            zone: zoneSetting(settings["calendar.time_zone"]),
            wake: wakeDeps.store,
            ...(deps.outages ? { outages: deps.outages } : {}),
            wakeButton: (day) => {
              const ask = routineStore.getWakeAsk(userId, day);
              return ask && { ask, checkinAt: routineStore.getCheckin(userId, "wake", day) };
            },
            lateGraceMinutes:
              Number.isInteger(lateGrace) && (lateGrace as number) > 0
                ? (lateGrace as number)
                : SETTINGS["monitor.late_start_grace_minutes"].default,
            wakeGraceMinutes: resolveCommitSettings(settings, "wake").graceMinutes,
            wakeUntracked: settings["routine.untracked_spans.wake"] as TimeSpan[] | undefined,
          },
        ),
      },
    };
  });
  return app;
}
