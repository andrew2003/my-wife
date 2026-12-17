/** The timed jobs of `monitor`; production and the dev runner start the same three. */

type JobRun = Promise<{ failed: string[] }>;

export interface MonitorJobs {
  runGapCheck(now: Date): JobRun;
  runLateStartCheck(now: Date): JobRun;
  runUrgentJob(now: Date): JobRun;
}

/** How often the jobs look for due work; a technical tick, not a user rule. */
export const MONITOR_JOB_TICK_MS = 5_000;

export function startMonitorJobs(
  jobs: MonitorJobs,
  opts: {
    now: () => Date;
    tickMs?: number;
    log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
  },
): { stop: () => void } {
  const timers = (["runGapCheck", "runLateStartCheck", "runUrgentJob"] as const).map((job) => {
    let running = false;
    // A failure that stays is logged once, not on every tick.
    let failing = new Set<string>();
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const { failed } = await jobs[job](opts.now());
        const fresh = failed.filter((id) => !failing.has(id));
        failing = new Set(failed);
        if (fresh.length > 0) opts.log.warn({ job, failed: fresh }, "monitor job incomplete");
      } catch (err) {
        opts.log.error({ job, err }, "monitor job failed");
      } finally {
        running = false;
      }
    };
    return setInterval(() => void tick(), opts.tickMs ?? MONITOR_JOB_TICK_MS);
  });
  return { stop: () => timers.forEach((t) => clearInterval(t)) };
}
