import type { FileBodyInit } from "./file-body";

/** A short pause before the second attempt. */
const RETRY_BACKOFF_MS = 500;
/** One call plus one retry. */
const MAX_ATTEMPTS = 2;
const GOOGLE_HOST = "generativelanguage.googleapis.com";

/** Google refuses a bad key with 400, so only the reason in the body tells it apart. */
export async function isGoogleInvalidKey(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => null)) as {
    error?: { details?: unknown };
  } | null;
  const details = body?.error?.details;
  return (
    Array.isArray(details) &&
    details.some((d) => (d as { reason?: unknown } | null)?.reason === "API_KEY_INVALID")
  );
}

/** Why a call failed, in the words of the degraded status. Never carries the key or the reply. */
export class ModelCallError extends Error {
  readonly reason: "no_credit" | "key_invalid" | "provider_down";
  constructor(status: number, keyRefused = status === 401 || status === 403) {
    super(`llm_call_failed_${status}`);
    this.name = "ModelCallError";
    this.reason = keyRefused ? "key_invalid" : status === 402 ? "no_credit" : "provider_down";
  }
}

export interface PostModelOptions {
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Instead of `body` for a request that carries a file (`fileBody`). */
  fileBody?: () => FileBodyInit;
  /** Upper bound of the whole call, the retry included. */
  timeoutMs: number;
  backoffMs?: number;
}

const temporary = (status: number) => status === 429 || status >= 500;

/**
 * One request to a model provider: a single time limit, and one retry after a lost connection, a
 * rate limit or a server error. A redirect is refused, so the key never reaches another host.
 */
export async function postModel(fetchFn: typeof fetch, o: PostModelOptions): Promise<unknown> {
  const signal = AbortSignal.timeout(o.timeoutMs);
  const json = o.fileBody ? undefined : JSON.stringify(o.body);
  // A streamed body is used up by an attempt, so each one gets its own.
  const init = (): RequestInit => {
    const part = o.fileBody?.() ?? { body: json!, headers: {} };
    return {
      ...part,
      method: "POST",
      headers: { "content-type": "application/json", ...o.headers, ...part.headers },
      redirect: "error",
      signal,
    };
  };
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= MAX_ATTEMPTS;
    try {
      const res = await fetchFn(o.url, init());
      if (res.ok) return await res.json();
      if (res.status === 400 && new URL(o.url).host === GOOGLE_HOST) {
        if (await isGoogleInvalidKey(res)) throw new ModelCallError(res.status, true);
      }
      if (last || !temporary(res.status)) throw new ModelCallError(res.status);
    } catch (error) {
      if (last || signal.aborted || error instanceof ModelCallError) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, o.backoffMs ?? RETRY_BACKOFF_MS));
  }
}
