/**
 * Decides only when the question expiry sweep runs: one repeating BullMQ job without data. The
 * question table is the truth, so losing Redis or restarting loses no work; the job itself is
 * registered again on a timer, because Redis can lose it while this process keeps running.
 */
import { Queue, Worker, type ConnectionOptions } from "bullmq";

const QUEUE = "notify-question-expiry";
const SCHEDULER_ID = "question-expiry";
/** How often due questions are looked for; a technical tick, not a user rule. */
const DEFAULT_TICK_MS = 60_000;
/** How often the job is registered again; a technical tick. */
const REGISTER_MS = 5 * 60_000;

export interface QuestionExpirySchedulerOptions {
  redisUrl: string;
  /** Isolates a worktree inside the shared Redis, like the NATS subject prefix. */
  keyPrefix: string;
  run: (now: Date) => Promise<unknown>;
  now: () => Date;
  tickMs?: number;
  /** Queue and job names; default to the question expiry sweep, so another sweep can reuse this. */
  queue?: string;
  schedulerId?: string;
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
export function startQuestionExpiryScheduler(opts: QuestionExpirySchedulerOptions) {
  const shared = { connection: connectionOf(opts.redisUrl), prefix: `${opts.keyPrefix}bull` };
  let reported = false;
  // Only the first error until a run succeeds: a lost connection repeats on every retry.
  const report = (err: unknown) => {
    if (!reported) opts.log.error({ err }, "question expiry scheduler failed");
    reported = true;
  };
  const queueName = opts.queue ?? QUEUE;
  const queue = new Queue(queueName, shared);
  queue.on("error", report);
  const worker = new Worker(
    queueName,
    async () => {
      await opts.run(opts.now());
      reported = false;
    },
    shared,
  );
  worker.on("error", report);
  worker.on("failed", (_job, err) => report(err));
  let registering = false;
  const register = () => {
    if (registering) return;
    registering = true;
    queue
      .upsertJobScheduler(
        opts.schedulerId ?? SCHEDULER_ID,
        { every: opts.tickMs ?? DEFAULT_TICK_MS },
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
      await worker.close(reported);
      await queue.close();
    },
  };
}
