/**
 * The timers of the service, started by its `main.ts` and by the one of the dev runner, each with
 * its own clock. `createApp` never starts one, so tests drive the jobs themselves.
 */
import type { FastifyInstance } from "fastify";

/** Technical ticks, not user rules: every due time comes from the user's settings. */
const MINUTE_TICK_MS = 60_000;
/** Ended sessions are announced well under the heartbeat gap that follows. */
const SESSION_END_TICK_MS = 5_000;

interface Job {
  name: string;
  everyMs: number;
  run: (app: FastifyInstance, now: Date) => Promise<{ failed: string[] }>;
  /** Absent means always. */
  enabled?: (app: FastifyInstance) => boolean;
}

const JOBS: readonly Job[] = [
  { name: "action-items", everyMs: MINUTE_TICK_MS, run: (a, t) => a.runActionItemJob(t) },
  { name: "session-end", everyMs: SESSION_END_TICK_MS, run: (a, t) => a.runSessionJob(t) },
  { name: "sleep", everyMs: MINUTE_TICK_MS, run: (a, t) => a.runSleepJob(t) },
  {
    name: "wake",
    everyMs: MINUTE_TICK_MS,
    run: (a, t) => a.runWakeJob(t),
    // A challenge nobody received would count against the day.
    enabled: (a) => a.sendsWakePhotoRequests,
  },
  { name: "routines", everyMs: MINUTE_TICK_MS, run: (a, t) => a.runRoutineJob(t) },
  { name: "day-end", everyMs: MINUTE_TICK_MS, run: (a, t) => a.runDayEndJob(t) },
  { name: "week-boundary", everyMs: MINUTE_TICK_MS, run: (a, t) => a.runWeekBoundaryJob(t) },
  { name: "special-modes", everyMs: MINUTE_TICK_MS, run: (a, t) => a.runSpecialModesJob(t) },
];

/**
 * Starts every job and returns a function that stops them. A tick is skipped while the previous
 * run of the same job is still going. Failures are logged and the next tick runs as usual.
 */
export function startScheduledJobs(
  app: FastifyInstance,
  now: () => Date = () => new Date(),
): () => void {
  const jobs = JOBS.filter((job) => {
    const on = job.enabled?.(app) ?? true;
    if (!on) app.log.warn({ job: job.name }, "scheduled job is off: its sender is not wired");
    return on;
  });
  const timers = jobs.map((job) => {
    let running = false;
    return setInterval(() => {
      if (running) return;
      running = true;
      void job
        .run(app, now())
        .then(({ failed }) => {
          if (failed.length > 0) {
            app.log.warn({ job: job.name, failed: failed.length }, "scheduled job partly failed");
          }
        })
        .catch((err: unknown) => app.log.error({ err, job: job.name }, "scheduled job failed"))
        .finally(() => {
          running = false;
        });
    }, job.everyMs);
  });
  return () => timers.forEach((timer) => clearInterval(timer));
}
