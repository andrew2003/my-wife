/** The timer of the conversation summary job and its technical settings. */

const DEFAULT_JOB_MINUTES = 15;
/** About 6,000 tokens: well inside the input limit of any current chat model. */
export const DEFAULT_SUMMARY_BATCH_CHARS = 24_000;
const DEFAULT_RETRY_HOURS = 24;

/**
 * How often the job runs, how much transcript one model call gets and how long a refused summary
 * waits before the next try; not user rules.
 */
export function loadSummaryJobConfig(env: Record<string, string | undefined> = process.env) {
  const read = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    intervalMs: read(env.AI_SUMMARY_JOB_MINUTES, DEFAULT_JOB_MINUTES) * 60_000,
    batchMaxChars: read(env.AI_SUMMARY_BATCH_CHARS, DEFAULT_SUMMARY_BATCH_CHARS),
    retryAfterMs: read(env.AI_SUMMARY_RETRY_HOURS, DEFAULT_RETRY_HOURS) * 3_600_000,
  };
}

/** Runs `run` every `intervalMs`; a tick that finds the last one still running is skipped. */
export function startSummaryJob(
  run: () => Promise<unknown>,
  o: { intervalMs: number; warn: (fields: Record<string, unknown>, message: string) => void },
): { stop: () => void } {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch (error) {
      o.warn(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "conversation summary job failed",
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), o.intervalMs);
  return { stop: () => clearInterval(timer) };
}
