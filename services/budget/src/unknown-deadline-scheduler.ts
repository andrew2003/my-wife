/**
 * Decides only when the unknown-deadline sweep runs (ADR 0003): one repeating BullMQ job without
 * data. The ledger is the truth, so losing Redis or restarting loses no work; the job itself is
 * registered again on a timer, because Redis can lose it while this process keeps running.
 */
import { Queue, Worker, type ConnectionOptions } from "bullmq";

const QUEUE = "budget-unknown-deadline";
const SCHEDULER_ID = "unknown-deadline";
/** How often due anomalies are looked for; a technical tick, not a user rule. */
const TICK_MS = 60_000;
/** How often the job is registered again; a technical tick. */
const REGISTER_MS = 5 * 60_000;

export interface UnknownDeadlineSchedulerOptions {
  redisUrl: string;
  /** Isolates a worktree inside the shared Redis, like the NATS subject prefix. */
  keyPrefix: string;
  run: (now: Date) => Promise<void>;
  now: () => Date;
  log: { error: (details: object, message: string) => void };
}

function connectionOf(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    db: Number(url.pathname.slice(1) || 0),
    ...(url.protocol === "rediss:" ? { tls: {} } : {}),
    // Required by BullMQ workers: commands wait for Redis instead of failing.
    maxRetriesPerRequest: null,
  };
}

/** Starts without waiting for Redis: the service must come up while Redis is still down. */
export function startUnknownDeadlineScheduler(opts: UnknownDeadlineSchedulerOptions) {
  const shared = { connection: connectionOf(opts.redisUrl), prefix: `${opts.keyPrefix}bull` };
  let reported = false;
  // Only the first error until a run succeeds: a lost connection repeats on every retry.
  const report = (err: unknown) => {
    if (!reported) opts.log.error({ err }, "unknown-deadline scheduler failed");
    reported = true;
  };
  const queue = new Queue(QUEUE, shared);
  queue.on("error", report);
  const worker = new Worker(
    QUEUE,
    async () => {
      await opts.run(opts.now());
      reported = false;
    },
    shared,
  );
  worker.on("error", report);
  worker.on("failed", (_job, err) => report(err));
  // Registering is idempotent. One call at a time, so none pile up while Redis is away.
  let registering = false;
  const register = () => {
    if (registering) return;
    registering = true;
    queue
      .upsertJobScheduler(
        SCHEDULER_ID,
        { every: TICK_MS },
        { name: "run", opts: { removeOnComplete: true, removeOnFail: true } },
      )
      .catch(report)
      .finally(() => (registering = false));
  };
  register();
  const registerTimer = setInterval(register, REGISTER_MS);

  return {
    async stop(): Promise<void> {
      clearInterval(registerTimer);
      // Forced after a failure, so a shutdown never waits for a lost Redis; a repeat is safe.
      await worker.close(reported);
      await queue.close();
    },
  };
}
