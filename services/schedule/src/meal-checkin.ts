/**
 * The check-in button of a committed routine on the button method (spec 22 sections 1 and 6,
 * #1720, #1723). The reminder is asked as an `ask.routine_checkin` question, which notify shows with a button
 * in chat and in Messages. The tap comes back as `notify.reply_received`.
 */
import { createHash } from "node:crypto";
import { IsoDateSchema, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { lateFromMs } from "./checkin-lateness";
import { questionDeadline } from "./quiet-deadline";
import { zoneSetting } from "./review";
import { resolveCommitSettings } from "./routine-commit";
import { followMoveDuringSend } from "./routine-moved";
import type { RoutineDeps, StarterRoutine } from "./routines";

const MINUTE_MS = 60_000;
const PREFIX = "checkin.";

export const CHECKIN_BUTTON_VALUE = "done";

/** A meal's window on one local day (UTC ms), asked about at `now`. */
export interface MealDay {
  date: string;
  startMs: number;
  endMs: number;
  now: Date;
  /** Asked below `commit`: no fault can follow. */
  trackOnly?: boolean;
}

/** `HH:MM` of an instant in `zone`. */
export function clockTime(ms: number, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
}

/**
 * The routine and local day are read back from the id, as the reply carries nothing else. The
 * digest keeps ids of users and of moved deadlines apart, within the 64 bytes of a chat button.
 */
export function checkinQuestionId(
  userId: string,
  routineId: string,
  date: string,
  deadlineMs: number,
  trackOnly = false,
): string {
  const digest = createHash("sha256")
    .update(`${userId}|${routineId}|${date}|${deadlineMs}${trackOnly ? "|track" : ""}`)
    .digest("hex")
    .slice(0, 16);
  return `${PREFIX}${routineId}.${date}.${digest}`;
}

export function parseCheckinQuestionId(
  id: string,
): { routineId: string; date: string } | undefined {
  if (!id.startsWith(PREFIX)) return undefined;
  const [routineId, date] = id.slice(PREFIX.length).split(".");
  return routineId && date && IsoDateSchema.safeParse(date).success
    ? { routineId, date }
    : undefined;
}

/** One occurrence of a routine to check in; `dueMs` is the instant the grace counts from. */
export interface CheckinAsk {
  routineId: string;
  date: string;
  dueMs: number;
  graceMinutes: number;
  buttonLabelKey: string;
  /** Text shown by notify; `deadline` is added here. */
  params: Record<string, string | number>;
  askedAt: Date;
  startMs?: number;
  trackOnly?: boolean;
}

/**
 * False when the question is asked in quiet hours that do not end before the deadline: `notify`
 * holds it until they end (spec 31 section 1) and drops it once expired.
 */
export function reachesChat(
  raw: Record<string, unknown>,
  askedAt: Date,
  deadlineMs: number,
): boolean {
  const quiet = SETTINGS["notify.quiet_hours"].schema.safeParse(raw["notify.quiet_hours"]);
  const seenAt = questionDeadline(
    askedAt,
    0,
    quiet.success ? quiet.data : SETTINGS["notify.quiet_hours"].default,
    zoneSetting(raw["calendar.time_zone"]),
  ).getTime();
  return seenAt === askedAt.getTime() || seenAt < deadlineMs;
}

/**
 * Asks once for the check-in of this routine and day, and keeps what was said: the day is judged
 * by that deadline, whatever is edited later. Only a question asked at `track` is followed by
 * another, when the routine is committed since or moved later (#1751). A late tap is not
 * accepted: the question ends with the deadline.
 */
export async function askCheckin(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  ask: CheckinAsk,
): Promise<void> {
  const { routineId, date, dueMs, graceMinutes } = ask;
  if (deps.store.getCheckin(userId, routineId, date)) return;
  const asked = deps.store.getAsked(userId, routineId, date);
  const askAgain = asked?.trackOnly && (!ask.trackOnly || asked.sent !== undefined);
  if (asked && !asked.messageOnly && !askAgain) return;
  const deadlineMs = dueMs + graceMinutes * MINUTE_MS;
  const questionId = checkinQuestionId(userId, routineId, date, deadlineMs, ask.trackOnly);
  if (deps.store.hasReminded(userId, questionId)) return;
  await deps.plan.publish({
    id: `ask-${questionId}`,
    type: "ask.routine_checkin",
    occurredAt: deps.plan.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload: {
      questionId,
      kind: "routine_checkin",
      subjectRef: `routine:${routineId}`,
      options: [{ value: CHECKIN_BUTTON_VALUE, labelKey: ask.buttonLabelKey }],
      // Lateness counts whole minutes: the button works while a tap is still in time.
      expiresAt: new Date(lateFromMs(dueMs, graceMinutes)).toISOString(),
      params: {
        ...ask.params,
        deadline: clockTime(deadlineMs, zoneSetting(raw["calendar.time_zone"])),
      },
    },
  } as EventEnvelope);
  deps.store.markReminded(userId, questionId);
  deps.store.putAsked(userId, routineId, date, {
    dueMs,
    graceMinutes,
    reachable: reachesChat(raw, ask.askedAt, deadlineMs),
    ...(ask.startMs === undefined ? {} : { startMs: ask.startMs }),
    ...(ask.trackOnly ? { trackOnly: true } : {}),
  });
  if (ask.trackOnly) await followMoveDuringSend(deps, userId, raw, routineId, date);
}

/** The question of a meal; a meal raised to `commit` after its plain reminder gets one too. */
export async function askMealCheckin(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  routine: StarterRoutine & { window: NonNullable<StarterRoutine["window"]> },
  day: MealDay,
): Promise<void> {
  await askCheckin(deps, userId, raw, {
    routineId: routine.id,
    date: day.date,
    dueMs: day.endMs,
    graceMinutes: resolveCommitSettings(raw, routine.id, day.startMs).graceMinutes,
    startMs: day.startMs,
    askedAt: day.now,
    trackOnly: day.trackOnly ?? false,
    buttonLabelKey: "routine.checkin_button",
    params: {
      messageKey: `routine.meal_checkin.${routine.id}`,
      from: routine.window.from,
      to: routine.window.to,
      minutes: routine.window.durationMinutes,
    },
  });
}
