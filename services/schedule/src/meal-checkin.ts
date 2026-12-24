/**
 * The check-in button of a committed routine on the button method (spec 22 sections 1 and 6,
 * #1720, #1723). The reminder is asked as an `ask.routine_checkin` question, which notify shows with a button
 * in chat and in Messages. The tap comes back as `notify.reply_received`.
 */
import { createHash } from "node:crypto";
import { IsoDateSchema, type EventEnvelope } from "@my-wife/contracts";
import { lateFromMs } from "./checkin-lateness";
import { zoneSetting } from "./review";
import { resolveCommitSettings } from "./routine-commit";
import type { RoutineDeps, StarterRoutine } from "./routines";

const MINUTE_MS = 60_000;
const PREFIX = "checkin.";

export const CHECKIN_BUTTON_VALUE = "done";

/** A meal's window on one local day; `endMs` is the UTC instant it closes. */
export interface MealDay {
  date: string;
  endMs: number;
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
): string {
  const digest = createHash("sha256")
    .update(`${userId}|${routineId}|${date}|${deadlineMs}`)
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
}

/**
 * Asks once for the check-in of this day and deadline. A late tap is not accepted: the question
 * ends with the deadline.
 */
export async function askCheckin(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  ask: CheckinAsk,
): Promise<void> {
  const { routineId, date, dueMs, graceMinutes } = ask;
  if (deps.store.getCheckin(userId, routineId, date)) return;
  const deadlineMs = dueMs + graceMinutes * MINUTE_MS;
  const questionId = checkinQuestionId(userId, routineId, date, deadlineMs);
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
    graceMinutes: resolveCommitSettings(raw, routine.id).graceMinutes,
    buttonLabelKey: "routine.checkin_button",
    params: {
      messageKey: `routine.meal_checkin.${routine.id}`,
      from: routine.window.from,
      to: routine.window.to,
      minutes: routine.window.durationMinutes,
    },
  });
}
