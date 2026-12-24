/** A tap on the check-in button of a committed meal or user routine (#1720, #1723). */
import type { EventEnvelope } from "@my-wife/contracts";
import { isPastGrace } from "./checkin-lateness";
import { customOccurrence, customRoutine } from "./custom-checkin";
import { CHECKIN_BUTTON_VALUE, clockTime, parseCheckinQuestionId } from "./meal-checkin";
import { recordRoutineCheckin, resolveCommitSettings } from "./routine-commit";
import { zoneSetting, zonedInstant } from "./review";
import { buildStarterRoutines, type RoutineDeps } from "./routines";
import type { MessageRef } from "./wake";

export interface CheckinReply {
  /** Stable per question, so the answer is listed in Messages once. */
  id: string;
  message: MessageRef;
}

/** The instant the grace of that day counts from: a meal's window end, or the routine time. */
function dueInstant(
  deps: RoutineDeps,
  userId: string,
  raw: Record<string, unknown>,
  routineId: string,
  date: string,
): number | undefined {
  const own = customRoutine(deps, userId, routineId);
  if (own) return customOccurrence(own, raw, date)?.dueMs;
  const window = buildStarterRoutines(raw).find((r) => r.id === routineId)?.window;
  if (!window) return undefined;
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, m] = window.to.split(":").map(Number) as [number, number];
  return zonedInstant(y, mo, d, h, m, zoneSetting(raw["calendar.time_zone"]));
}

/**
 * Records the check-in for the day of the button, timed by the tap (never later than `now`), and
 * returns the answer to send. A tap after the deadline is recorded and still counts as missed.
 * Undefined for a reply that is not such a button, or a day already checked in.
 */
export async function answerMealCheckin(
  deps: RoutineDeps,
  judge: Pick<RoutineDeps, "readSettings">,
  event: EventEnvelope,
  now: Date,
): Promise<CheckinReply | undefined> {
  if (event.type !== "notify.reply_received") return;
  const { userId } = event;
  const { questionId, sourceService, kind, value, answeredAt } = (
    event as EventEnvelope<"notify.reply_received">
  ).payload;
  if (sourceService !== "schedule" || kind !== "routine_checkin") return;
  const asked = parseCheckinQuestionId(questionId);
  if (!userId || !asked || value !== CHECKIN_BUTTON_VALUE) return;
  const at = new Date(Math.min(Date.parse(answeredAt), now.getTime()));
  const raw = await deps.readSettings(userId);
  const due = dueInstant(deps, userId, raw, asked.routineId, asked.date);
  if (due === undefined) return;
  const { recorded } = await recordRoutineCheckin(
    deps,
    userId,
    asked.routineId,
    at,
    judge,
    asked.date,
  );
  if (!recorded) return;
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const late = isPastGrace(
    due,
    at.getTime(),
    resolveCommitSettings(raw, asked.routineId, due).graceMinutes,
  );
  return {
    id: `routine-checkin-reply-${questionId}`,
    message: {
      key: late ? "routine.checkin_late" : "routine.checkin_recorded",
      params: { time: clockTime(at.getTime(), zone) },
    },
  };
}
