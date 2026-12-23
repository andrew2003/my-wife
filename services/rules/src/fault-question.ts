/**
 * Asks the user, through `notify`, for the reason of a routine fault (spec 12 section 1,
 * ADR 0148). Only the answer that the chat took the message is proof of asking.
 */
import type { OutboundMessage } from "@my-wife/contracts";
import type { FaultQuestion } from "./fault";

/** A technical limit on one request, not a user rule. */
const ASK_TIMEOUT_MS = 10_000;

export function createFaultQuestionSender(opts: {
  notifyUrl: () => string;
  /** The clock the delivery instant is read from. */
  now: () => Date;
  fetchFn?: typeof fetch;
  warn?: (msg: string, fields: Record<string, unknown>) => void;
}) {
  const fetchFn = opts.fetchFn ?? fetch;
  return async (userId: string, question: FaultQuestion): Promise<Date | null> => {
    const message: OutboundMessage = {
      id: `fault-question-${question.id}`,
      class: "timed",
      message: {
        key: `rules.question.${question.type}`,
        params: { occurredAt: question.occurredAt },
      },
      // `notify` replaces it with the user's own language.
      locale: "vi",
      sourceService: "rules",
      isWakeUp: false,
      createdAt: opts.now().toISOString(),
    };
    try {
      const res = await fetchFn(`${opts.notifyUrl()}/internal/fault-questions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": userId },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`notify answered ${res.status}`);
      const body = (await res.json()) as { data?: { delivered?: unknown } };
      return body.data?.delivered === true ? opts.now() : null;
    } catch (err) {
      opts.warn?.("a fault question was not sent", {
        err: err instanceof Error ? err.message : "unknown",
      });
      return null;
    }
  };
}
