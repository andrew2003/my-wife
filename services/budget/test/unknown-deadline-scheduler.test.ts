import { beforeEach, describe, expect, it, vi } from "vitest";
import { startUnknownDeadlineScheduler } from "../src/unknown-deadline-scheduler";

const bull = vi.hoisted(() => ({
  queue: undefined as undefined | { name: string; opts: Record<string, unknown> },
  schedulers: [] as unknown[][],
  processor: undefined as undefined | (() => Promise<void>),
  workerOpts: undefined as undefined | Record<string, unknown>,
  closed: [] as string[],
  listeners: [] as ((err: Error) => void)[],
}));

vi.mock("bullmq", () => ({
  Queue: class {
    constructor(name: string, opts: Record<string, unknown>) {
      bull.queue = { name, opts };
    }
    on(_e: string, listener: (err: Error) => void) {
      bull.listeners.push(listener);
    }
    async upsertJobScheduler(...args: unknown[]) {
      bull.schedulers.push(args);
    }
    async close() {
      bull.closed.push("queue");
    }
  },
  Worker: class {
    constructor(_n: string, processor: () => Promise<void>, opts: Record<string, unknown>) {
      bull.processor = processor;
      bull.workerOpts = opts;
    }
    on(_e: string, listener: (err: Error) => void) {
      bull.listeners.push(listener);
    }
    async close() {
      bull.closed.push("worker");
    }
  },
}));

const NOW = new Date("2026-03-05T10:00:00Z");
const log = { error: vi.fn() };

describe("unknown-deadline scheduler (#1000)", () => {
  beforeEach(() => {
    bull.schedulers.length = 0;
    bull.closed.length = 0;
    bull.listeners.length = 0;
  });

  it("registers one repeating job without data and runs the sweep with the injected time", async () => {
    const run = vi.fn(async () => undefined);
    const scheduler = startUnknownDeadlineScheduler({
      redisUrl: "redis://user:secret@redis.test:6390/2",
      keyPrefix: "branch.",
      run,
      now: () => NOW,
      log,
    });
    expect(bull.schedulers).toEqual([
      ["unknown-deadline", { every: 60_000 }, expect.objectContaining({ name: "run" })],
    ]);
    expect(bull.queue!.opts.prefix).toBe("branch.bull");
    expect(bull.workerOpts!.prefix).toBe("branch.bull");
    expect(bull.workerOpts!.connection).toEqual(
      expect.objectContaining({
        host: "redis.test",
        port: 6390,
        username: "user",
        password: "secret",
        db: 2,
      }),
    );
    await bull.processor!();
    expect(run).toHaveBeenCalledExactlyOnceWith(NOW);
    await scheduler.stop();
    expect(bull.closed).toEqual(["worker", "queue"]);
  });

  it("registers the job again on a timer, so it returns after Redis loses its data", async () => {
    vi.useFakeTimers();
    try {
      const scheduler = startUnknownDeadlineScheduler({
        redisUrl: "redis://localhost:6379",
        keyPrefix: "",
        run: async () => undefined,
        now: () => NOW,
        log,
      });
      expect(bull.schedulers).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(bull.schedulers).toHaveLength(2);
      expect(bull.schedulers[1]).toEqual(bull.schedulers[0]);
      await scheduler.stop();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(bull.schedulers).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a lost Redis connection once, not on every reconnect attempt", async () => {
    log.error.mockClear();
    const scheduler = startUnknownDeadlineScheduler({
      redisUrl: "redis://localhost:6379",
      keyPrefix: "",
      run: async () => undefined,
      now: () => NOW,
      log,
    });
    for (const listener of bull.listeners) listener(new Error("down"));
    for (const listener of bull.listeners) listener(new Error("down"));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(bull.queue!.opts.prefix).toBe("bull");
    await scheduler.stop();
  });
});
