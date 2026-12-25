import { CarryOverRuleSchema, SETTINGS, type TimeRange } from "@my-wife/contracts";
import { addDays } from "./week-plan";
import { zoneParts, zoneSetting } from "./review";
import { envelope, type PlanDeps, type PlanTask, type TaskPriority } from "./plan";
import { questionDeadline } from "./quiet-deadline";
import { stopSession, type SessionStore } from "./sessions";

type CarryOverRule = "roll_forward" | "lower_priority" | "ask";
export const CARRY_OVER_ANSWERS = ["roll_forward", "lower_priority", "skip"] as const;
export type CarryOverAnswer = (typeof CARRY_OVER_ANSWERS)[number];

/**
 * An unanswered question falls back to `roll_forward` after this long (decisions.md, M3 audit),
 * counted from the end of quiet hours if it was asked in them.
 * Known default: there is no settings key yet, so it is an injected option (ADR pending).
 */
export const DEFAULT_ASK_EXPIRY_MS = 86_400_000;

/**
 * A session stops holding back the carry this long after the task's local day ended (#1778),
 * or after an unanswered carry-over question expired (#1811).
 * Longer than the longest session plus a day's pauses at their defaults.
 * No settings key yet, so it is an injected option.
 */
export const DEFAULT_MAX_SESSION_DEFER_MS = 6 * 3_600_000;

export interface CarryOverOptions {
  askExpiryMs?: number;
  maxSessionDeferMs?: number;
  /**
   * A task with a session that has not ended is left to a later run, up to the limit above.
   * After it the session is ended together with the carry or the question.
   */
  sessions?: SessionStore;
}

const DEMOTE: Record<TaskPriority, TaskPriority> = { high: "normal", normal: "low", low: "low" };

export interface CarryOverSettings {
  rule: CarryOverRule;
  maxTimes: number;
  /** IANA zone of the user; task days are dates in this zone. */
  zone: string;
  /** `notify.quiet_hours`: a question asked in them is seen only when they end. */
  quietHours: TimeRange;
}

/** Reads the settings carry-over uses; invalid or missing values fall back to registry defaults. */
export function resolveCarryOverSettings(values: Record<string, unknown>): CarryOverSettings {
  const rule = CarryOverRuleSchema.safeParse(values["schedule.carry_over_rule"]);
  const max = values["schedule.carry_over_max_times"];
  const quiet = SETTINGS["notify.quiet_hours"].schema.safeParse(values["notify.quiet_hours"]);
  return {
    rule: rule.success ? rule.data : SETTINGS["schedule.carry_over_rule"].default,
    zone: zoneSetting(values["calendar.time_zone"]),
    quietHours: quiet.success ? quiet.data : SETTINGS["notify.quiet_hours"].default,
    maxTimes:
      typeof max === "number" && Number.isInteger(max) && max > 0
        ? max
        : SETTINGS["schedule.carry_over_max_times"].default,
  };
}

/** The user's local date at `now`. */
export function todayOf(now: Date, zone: string): string {
  const { y, mo, d } = zoneParts(now.getTime(), zone);
  return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** The day a carried task lands on: the day after its own, or today when the job ran late. */
const targetDay = (task: PlanTask, today: string) => {
  const next = addDays(task.day, 1);
  return today > next ? today : next;
};

/** Moves the task to its next day and announces it; rolls everything back if the publish fails. */
async function carry(deps: PlanDeps, task: PlanTask, demote: boolean, today: string) {
  const before = {
    day: task.day,
    state: task.state,
    count: task.carriedCount,
    prio: task.priority,
  };
  const toDay = targetDay(task, today);
  task.day = toDay;
  task.state = "planned";
  task.carriedCount += 1;
  task.pendingAsk = null;
  if (demote) task.priority = DEMOTE[task.priority];
  try {
    await deps.publish(
      envelope(deps, `task-carried-${task.id}-${task.carriedCount}`, "task.carried", task.userId, {
        taskId: task.id,
        carriedCount: task.carriedCount,
        toDay,
      }),
    );
  } catch (err) {
    task.day = before.day;
    task.state = before.state;
    task.carriedCount = before.count;
    task.priority = before.prio;
    throw err;
  }
}

async function ask(deps: PlanDeps, task: PlanTask, settings: CarryOverSettings, expiryMs: number) {
  const questionId = `carry-${task.id}-${task.carriedCount}`;
  const { quietHours, zone } = settings;
  const expiresAt = questionDeadline(deps.now(), expiryMs, quietHours, zone).toISOString();
  task.pendingAsk = { questionId, expiresAt };
  try {
    await deps.publish(
      envelope(
        deps,
        `ask-carry-over-${task.id}-${task.carriedCount}`,
        "ask.carry_over",
        task.userId,
        {
          questionId,
          kind: "carry_over",
          subjectRef: `task:${task.id}`,
          options: CARRY_OVER_ANSWERS.map((value) => ({
            value,
            labelKey: `schedule.carry_over.option.${value}`,
          })),
          expiresAt,
          params: {
            title: task.title,
            carriedCount: task.carriedCount,
            maxTimes: settings.maxTimes,
          },
        },
      ),
    );
    task.state = "planned";
  } catch (err) {
    task.pendingAsk = null;
    throw err;
  }
}

/**
 * A carried or asked task is no longer running, so its open session ends now; otherwise it
 * could neither be finished early nor started again (#1789). If `session.ended` cannot be sent,
 * the session job sends it later.
 */
async function endOpenSession(deps: PlanDeps, task: PlanTask, sessions?: SessionStore) {
  const open = sessions?.activeForTask(task.userId, task.id);
  if (!sessions || !open) return;
  await stopSession({ plan: deps, sessions }, task.userId, open.id, undefined, true).catch(
    () => undefined,
  );
}

/**
 * Day-end job. Every task of a past day still `planned` or `in_progress` is handled by the
 * carry-over rule; once `carry_over_max_times` is reached the bot asks regardless of the rule.
 * A task with an open question is left alone until it expires, then it rolls forward.
 * A running or paused session defers its task, so the session can still be finished (#1297), but
 * no longer than `maxSessionDeferMs` past the task's day, however often it is restarted (#1778).
 * A session still open then ends with the carry or the question.
 * An expired question is deferred the same way, with the limit counted from its expiry (#1811).
 * Idempotent: a carried task sits on a later day, an asked task holds its open question.
 */
export async function runDayEndJob(
  deps: PlanDeps,
  readSettings: (userId: string) => Promise<Record<string, unknown>>,
  options: CarryOverOptions = {},
): Promise<{ carried: string[]; asked: string[]; failed: string[] }> {
  const now = deps.now();
  const expiryMs = options.askExpiryMs ?? DEFAULT_ASK_EXPIRY_MS;
  const deferMs = options.maxSessionDeferMs ?? DEFAULT_MAX_SESSION_DEFER_MS;
  const result = { carried: [] as string[], asked: [] as string[], failed: [] as string[] };
  const cache = new Map<string, CarryOverSettings>();
  for (const task of deps.store.allTasks()) {
    if (task.state !== "planned" && task.state !== "in_progress") continue;
    try {
      let settings = cache.get(task.userId);
      if (!settings) {
        settings = resolveCarryOverSettings(await readSettings(task.userId));
        cache.set(task.userId, settings);
      }
      const today = todayOf(now, settings.zone);
      if (task.day >= today) continue;
      const open = options.sessions?.activeForTask(task.userId, task.id);
      if (task.pendingAsk) {
        const expiredMs = now.getTime() - Date.parse(task.pendingAsk.expiresAt);
        if (expiredMs < 0 || (open && expiredMs < deferMs)) continue;
        await carry(deps, task, false, today);
        await endOpenSession(deps, task, options.sessions);
        result.carried.push(task.id);
        continue;
      }
      // True while less than `deferMs` has passed since the local midnight that ended the day.
      const mayDefer = todayOf(new Date(now.getTime() - deferMs), settings.zone) <= task.day;
      if (open && mayDefer) continue;
      // A task still running is stopped by the server (it returns to `planned`) only together
      // with the carry or the question, so a failed publish leaves it untouched.
      if (settings.rule === "ask" || task.carriedCount >= settings.maxTimes) {
        await ask(deps, task, settings, expiryMs);
        result.asked.push(task.id);
      } else {
        await carry(deps, task, settings.rule === "lower_priority", today);
        result.carried.push(task.id);
      }
      await endOpenSession(deps, task, options.sessions);
    } catch {
      result.failed.push(task.id);
    }
  }
  return result;
}

export type AnswerResult =
  | { ok: true; task: PlanTask }
  | { ok: false; error: "not_in_plan" | "no_open_question" | "invalid_answer" };

/** The user answers `ask.carry_over`. A stale or repeated answer is refused. */
export async function answerCarryOver(
  deps: PlanDeps,
  userId: string,
  taskId: string,
  questionId: string,
  value: string,
  readSettings: (userId: string) => Promise<Record<string, unknown>>,
  sessions?: SessionStore,
): Promise<AnswerResult> {
  const task = deps.store.getTask(userId, taskId);
  if (!task) return { ok: false, error: "not_in_plan" };
  if (!CARRY_OVER_ANSWERS.includes(value as CarryOverAnswer))
    return { ok: false, error: "invalid_answer" };
  // A task finished or given up in the meantime is not reopened by an answer.
  const open = task.state === "planned" || task.state === "in_progress";
  if (!open || !task.pendingAsk || task.pendingAsk.questionId !== questionId)
    return { ok: false, error: "no_open_question" };
  const pending = task.pendingAsk;
  if (value === "skip") {
    task.state = "skipped";
    task.pendingAsk = null;
    await endOpenSession(deps, task, sessions);
    return { ok: true, task };
  }
  try {
    const zone = resolveCarryOverSettings(await readSettings(userId)).zone;
    await carry(deps, task, value === "lower_priority", todayOf(deps.now(), zone));
  } catch (err) {
    task.pendingAsk = pending;
    throw err;
  }
  await endOpenSession(deps, task, sessions);
  return { ok: true, task };
}

/**
 * An answer given in chat or Messages (`notify.reply_received`, #1818). `schedule` decides whether
 * it still counts: before the expiry it does; after it only while the day-end job is deferring the
 * question, that is with an open session and within `maxSessionDeferMs` of the expiry.
 * Returns the answered task, or undefined when nothing was changed.
 */
export async function applyCarryOverReply(
  deps: PlanDeps,
  userId: string,
  reply: { questionId: string; value: string; answeredAt: string },
  readSettings: (userId: string) => Promise<Record<string, unknown>>,
  options: CarryOverOptions = {},
): Promise<PlanTask | undefined> {
  const { questionId, value, answeredAt } = reply;
  const task = deps.store
    .allTasks()
    .find((t) => t.userId === userId && t.pendingAsk?.questionId === questionId);
  if (!task?.pendingAsk) return;
  const lateMs = Date.parse(answeredAt) - Date.parse(task.pendingAsk.expiresAt);
  const deferMs = options.maxSessionDeferMs ?? DEFAULT_MAX_SESSION_DEFER_MS;
  const open = options.sessions?.activeForTask(userId, task.id);
  if (lateMs >= 0 && !(open && lateMs < deferMs)) return;
  const res = await answerCarryOver(
    deps,
    userId,
    task.id,
    questionId,
    value,
    readSettings,
    options.sessions,
  );
  return res.ok ? res.task : undefined;
}
