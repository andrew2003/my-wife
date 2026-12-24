import type { MessageTopic, Question } from "@my-wife/contracts";
import { optionLabel } from "../i18n";
import { topicOf } from "../topic";
import { isCheckinQuestion } from "./routine-checkin";

/** Label and topic of the thread entries that record an answered question. */
export function answeredFacts(
  question: Question | undefined,
  value: string,
  locale: Parameters<typeof optionLabel>[1],
): { label: string; topic: MessageTopic } {
  const option = question?.options.find((o) => o.value === value);
  return {
    label: option ? optionLabel(option, locale) : value,
    topic: isCheckinQuestion(question)
      ? "routine"
      : topicOf({ sourceService: question?.sourceService ?? "notify" }),
  };
}
