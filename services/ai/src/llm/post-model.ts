/** A short pause before the second attempt. */
const RETRY_BACKOFF_MS = 500;
/** One call plus one retry. */
const MAX_ATTEMPTS = 2;

/** Why a call failed, in the words of the degraded status. Never carries the key or the reply. */
export class ModelCallError extends Error {
  readonly reason: "no_credit" | "key_invalid" | "provider_down";
  constructor(status: number) {
    super(`llm_call_failed_${status}`);
    this.name = "ModelCallError";
    this.reason =
      status === 401 || status === 403
        ? "key_invalid"
        : status === 402
          ? "no_credit"
          : "provider_down";
  }
}

export interface PostModelOptions {
  url: string;
  headers: Record<string, string>;
  body: unknown;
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
  const init = {
    method: "POST",
    headers: { "content-type": "application/json", ...o.headers },
    body: JSON.stringify(o.body),
    redirect: "error" as const,
    signal,
  };
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= MAX_ATTEMPTS;
    try {
      const res = await fetchFn(o.url, init);
      if (res.ok) return await res.json();
      if (last || !temporary(res.status)) throw new ModelCallError(res.status);
    } catch (error) {
      if (last || signal.aborted || error instanceof ModelCallError) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, o.backoffMs ?? RETRY_BACKOFF_MS));
  }
}
