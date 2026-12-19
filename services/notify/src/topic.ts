import type { MessageTopic, OutboundMessage } from "@my-wife/contracts";

/**
 * Topic of an inbox message (ADR 0118). The sender decides it with `message.topic`; when it
 * is absent the topic follows from the sender: wake-up is a routine, schedule and monitor
 * (tasks, timetable blocks, focus sessions) and digests are tasks, budget, ingest and rules
 * are money, everything else is `other`.
 */
export function topicOf(
  message: Pick<OutboundMessage, "sourceService"> &
    Partial<Pick<OutboundMessage, "topic" | "isWakeUp" | "class">>,
): MessageTopic {
  if (message.topic) return message.topic;
  if (message.isWakeUp) return "routine";
  if (message.class === "digest") return "task";
  switch (message.sourceService) {
    case "schedule":
    case "monitor":
      return "task";
    case "budget":
    case "ingest":
    case "rules":
      return "money";
    default:
      return "other";
  }
}
