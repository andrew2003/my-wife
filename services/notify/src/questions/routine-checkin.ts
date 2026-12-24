/**
 * The check-in button of a routine (spec 22 section 6, #1720). `schedule` asks it as an
 * `ask.routine_checkin` question of kind `routine_checkin`: the message is the routine reminder
 * itself, and `schedule` answers the tap, so no generic confirmation follows.
 */
import type { Locale, OutboundMessage, Question } from "@my-wife/contracts";
import { renderMessage } from "../i18n";
import type { StoredQuestion } from "./question-service";

export const isCheckinQuestion = (question: Question | undefined): boolean =>
  question?.sourceService === "schedule" && question.kind === "routine_checkin";

/**
 * The reminder the question stands for, in the user's locale, with the text listed in Messages
 * (the web has no catalogue for these keys). Without words for it the general question is asked.
 */
export function checkinMessage(message: OutboundMessage, locale: Locale) {
  const { params } = message.message;
  const named = { key: String(params.messageKey ?? ""), params };
  const ref = renderMessage(named, locale) === named.key ? message.message : named;
  return {
    message: { ...message, message: ref, locale, topic: "routine" as const },
    text: renderMessage(ref, locale),
  };
}

/** True when a tap on this question came too late to be recorded. */
export function isClosedCheckin(
  record: StoredQuestion | undefined,
  userId: string,
  tappedAt: Date,
): boolean {
  return (
    !!record &&
    record.userId === userId &&
    isCheckinQuestion(record.question) &&
    record.question.state !== "answered" &&
    tappedAt.getTime() >= Date.parse(record.question.expiresAt)
  );
}
