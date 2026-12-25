/** The plain message of a routine that asks for no check-in (spec 22 section 1). */
import type { EventEnvelope } from "@my-wife/contracts";
import { followMoveDuringSend } from "./routine-moved";
import type { RoutineDeps } from "./routines";

export interface RoutineMessage {
  routineId: string;
  date: string;
  /** The instant the grace counts from. */
  dueMs: number;
  graceMinutes: number;
  /** Meals only: the start of the window. */
  startMs?: number;
  /** At `remind`: the message is remembered, so that a later time gets its own. */
  belowCommit: boolean;
  /** The settings the message was built from. */
  raw: Record<string, unknown>;
  payload: EventEnvelope<"routine.reminder_due">["payload"];
}

/**
 * Sends the message once per routine and day, and once more for each later time the routine is
 * moved to (#1751). State is saved only after a successful publish.
 */
export async function sendRoutineMessage(
  deps: RoutineDeps,
  userId: string,
  message: RoutineMessage,
): Promise<void> {
  const { routineId, date, dueMs, graceMinutes, startMs, belowCommit, payload } = message;
  const daily = `routine-reminder-${userId}-${routineId}-${date}`;
  const record = deps.store.getAsked(userId, routineId, date);
  const moved = belowCommit && record?.sent !== undefined;
  if (!moved && deps.store.hasReminded(userId, daily)) return;
  const id = moved ? `${daily}-${dueMs}` : daily;
  if (deps.store.hasReminded(userId, id) && moved) return;
  await deps.plan.publish({
    id,
    type: "routine.reminder_due",
    occurredAt: deps.plan.now().toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  } as EventEnvelope);
  deps.store.markReminded(userId, daily);
  deps.store.markReminded(userId, id);
  // A question already asked that day stays the ground of the week mark until the time moves.
  if (!belowCommit || (record && !record.messageOnly && !moved)) return;
  deps.store.putAsked(userId, routineId, date, {
    dueMs,
    graceMinutes,
    reachable: true,
    trackOnly: true,
    messageOnly: true,
    ...(startMs === undefined ? {} : { startMs }),
  });
  await followMoveDuringSend(deps, userId, message.raw, routineId, date);
}
