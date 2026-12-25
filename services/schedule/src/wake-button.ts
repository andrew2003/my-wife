/** A tap on the I-am-up button of the wake message (spec 22 section 3). */
import { isPastGrace } from "./checkin-lateness";
import { recordRoutineCheckin } from "./routine-commit";
import { localDate } from "./routine-defs";
import { zoneSetting } from "./review";
import type { RoutineDeps } from "./routines";
import type { MessageRef } from "./wake";

const MINUTE_MS = 60_000;

export interface WakeButtonDeps extends RoutineDeps {
  sendReply: (userId: string, message: MessageRef) => Promise<void>;
  /** The settings reader the deadline is judged with. */
  judge: Pick<RoutineDeps, "readSettings">;
}

/**
 * Checks in for the day of the button at `at`, the time of the tap, and answers in chat. The
 * button of an earlier day counts only while that day's deadline is still open.
 */
export async function pressWakeButton(
  deps: WakeButtonDeps,
  userId: string,
  day: string,
  at: Date,
): Promise<{ recorded: boolean }> {
  const raw = await deps.readSettings(userId);
  const ask = deps.store.getWakeAsk(userId, day);
  const open = ask && !isPastGrace(Date.parse(ask.wakeAt), at.getTime(), ask.graceMinutes);
  // Not awaited: a slow chat send must not stall check-in jobs, taps or notify's request (#1716).
  // The check-in is saved whether or not the chat takes the answer.
  const answer = (message: MessageRef) =>
    void deps.sendReply(userId, message).catch(() => undefined);
  if (day !== localDate(at, raw) && !open) {
    answer({ key: "routine.wake_button_expired", params: {} });
    return { recorded: false };
  }
  const result = await recordRoutineCheckin(deps, userId, "wake", at, deps.judge, day);
  if (!result.recorded) return result;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: zoneSetting(raw["calendar.time_zone"]),
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
  const minutes =
    !ask || ask.excused ? 0 : Math.floor((at.getTime() - Date.parse(ask.wakeAt)) / MINUTE_MS);
  answer(
    minutes === 0
      ? { key: "routine.wake_recorded", params: { time } }
      : { key: "routine.wake_recorded_late", params: { time, minutes } },
  );
  return result;
}
