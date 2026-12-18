import type { createApp } from "./app";

type RulesApp = Awaited<ReturnType<typeof createApp>>;

/** How often the rules jobs run; a technical tick, not a user rule. */
export const RULES_JOB_TICK_MS = 60_000;

/**
 * Runs the fault job, the trial job (settles ended trials) and the evidence purge on one tick
 * each. A tick of a job is skipped while its previous run is still going; a failing job never
 * stops the others.
 */
export function startRulesJobs(app: RulesApp, tickMs: number = RULES_JOB_TICK_MS) {
  const jobs: Record<string, (now: Date) => Promise<unknown>> = {
    "fault job": (now) => app.runFaultJob!(now),
    "trial job": (now) => app.runTrialJob!(now),
    "evidence purge": (now) => app.runEvidencePurge!(now),
  };
  const running = new Map<string, Promise<void>>();
  const timer = setInterval(() => {
    for (const [name, run] of Object.entries(jobs)) {
      if (running.has(name)) continue;
      const job = run(new Date())
        .then(() => undefined)
        .catch((err: unknown) => app.log.error({ err }, `${name} failed`))
        .finally(() => running.delete(name));
      running.set(name, job);
    }
  }, tickMs);
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all(running.values());
    },
  };
}
