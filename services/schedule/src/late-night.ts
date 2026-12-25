/**
 * The reminder of the late-night label (spec 22 section 3, #1484). It is asked as an
 * `ask.routine_checkin` question, so `notify` shows the quick reasons as buttons on it, in chat and
 * in Messages. The chosen reason is informational: it is kept on the night and changes no fault.
 */
import { createHash } from "node:crypto";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { clockTime } from "./meal-checkin";
import { questionDeadline } from "./quiet-deadline";
import { zoneSetting } from "./review";
import { sleepNightKey, type SleepNight, type SleepStore } from "./sleep";

const HOUR_MS = 60 * 60_000;
const PREFIX = "late-night.";
/** `notify` lists no action item for it: answering is optional. */
const SUBJECT_REF = "routine:sleep:late_night";

/** Quick reasons offered with the late-night label (locale keys `routine.late_night.reason.<id>`). */
export const LATE_NIGHT_QUICK_REASONS = ["urgent_work", "cannot_sleep"] as const;
export type LateNightReason = (typeof LATE_NIGHT_QUICK_REASONS)[number];

/**
 * The night is read back from the id (`late-night.<date>.<first or second>.<digest>`), as the reply
 * carries nothing else. With a reason it fits the 64 bytes of a chat button.
 */
function questionIdOf(night: SleepNight): string {
  const digest = createHash("sha256")
    .update(`${night.userId}|${sleepNightKey(night)}`)
    .digest("hex")
    .slice(0, 16);
  return `${PREFIX}${night.nightDate}.${night.second ? 2 : 1}.${digest}`;
}

export const isLateNightQuestionId = (id: string): boolean => id.startsWith(PREFIX);

/** The question stays open for `notify.question_expiry_hours` once quiet hours let it be seen. */
function expiryOf(raw: Record<string, unknown>, at: Date): Date {
  const quiet = SETTINGS["notify.quiet_hours"].schema.safeParse(raw["notify.quiet_hours"]);
  const hours = SETTINGS["notify.question_expiry_hours"].schema.safeParse(
    raw["notify.question_expiry_hours"],
  );
  return questionDeadline(
    at,
    Number(hours.success ? hours.data : SETTINGS["notify.question_expiry_hours"].default) * HOUR_MS,
    quiet.success ? quiet.data : SETTINGS["notify.quiet_hours"].default,
    zoneSetting(raw["calendar.time_zone"]),
  );
}

export function lateNightQuestion(
  raw: Record<string, unknown>,
  night: SleepNight,
  at: Date,
  occurredAt: Date,
): EventEnvelope {
  const questionId = questionIdOf(night);
  return {
    id: `ask-${questionId}`,
    type: "ask.routine_checkin",
    occurredAt: occurredAt.toISOString(),
    userId: night.userId,
    schemaVersion: 1,
    payload: {
      questionId,
      kind: "routine_checkin",
      subjectRef: SUBJECT_REF,
      options: LATE_NIGHT_QUICK_REASONS.map((value) => ({
        value,
        labelKey: `routine.late_night.reason.${value}`,
      })),
      expiresAt: expiryOf(raw, at).toISOString(),
      // It may arrive after quiet hours, so it says when the activity was.
      params: {
        messageKey: "routine.late_night_question",
        time: clockTime(at.getTime(), zoneSetting(raw["calendar.time_zone"])),
      },
    },
  } as EventEnvelope;
}

/** Keeps the tapped reason on the night the question was about, in the user's own nights only. */
export function recordLateNightReason(
  store: SleepStore,
  userId: string,
  questionId: string,
  value: string,
): void {
  const reason = LATE_NIGHT_QUICK_REASONS.find((r) => r === value);
  const [nightDate, which] = questionId.slice(PREFIX.length).split(".");
  if (!reason || !nightDate) return;
  const night = store.get(userId, which === "2" ? `${nightDate}#2` : nightDate);
  if (!night?.lateNightLabelledAt) return;
  night.lateNightReason = reason;
  store.put(night);
}
