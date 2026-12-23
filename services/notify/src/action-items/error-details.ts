import { ChatDeliveryError } from "./chat-health";

/** Constants such as `ECONNREFUSED` or a numeric SQL state; anything else could be data. */
const SAFE_CODE = /^(?:[A-Z][A-Z0-9_]{1,39}|\d{2,5}[A-Z0-9]{0,3})$/;
const SOURCES = /^(telegram|discord|identity)\b/;
const STATUS = /\b(?:HTTP|answered) (\d{3})\b/;

const codeOf = (err: Error) => {
  const { code } = err as { code?: unknown };
  return typeof code === "string" && SAFE_CODE.test(code) ? code : undefined;
};

interface ErrorDetails {
  reason: string;
  code?: string;
  source?: string;
  status?: number;
  network?: boolean;
  causeName?: string;
  causeCode?: string;
}

/**
 * What tells failures apart in a log line. Only allow-listed pieces are taken: the text of an
 * error may carry a bot token, a URL, a chat id or message content, so it is never copied.
 */
export function errorDetails(err: unknown): ErrorDetails {
  // The refusal only marks where the error came from; what it wraps says what failed.
  if (err instanceof ChatDeliveryError) return errorDetails(err.cause);
  if (!(err instanceof Error)) return { reason: "unknown" };
  const source = SOURCES.exec(err.message)?.[1];
  const status = source ? STATUS.exec(err.message)?.[1] : undefined;
  const cause = err.cause instanceof Error ? err.cause : undefined;
  return {
    reason: err.name,
    code: codeOf(err),
    source,
    status: status ? Number(status) : undefined,
    network: source && err.message.endsWith("network error") ? true : undefined,
    causeName: cause?.name,
    causeCode: cause && codeOf(cause),
  };
}
