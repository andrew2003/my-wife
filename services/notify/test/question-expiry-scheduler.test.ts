import { describe, expect, it, vi } from "vitest";
import { startQuestionExpiryScheduler } from "../src/questions/expiry-scheduler";

const redisUrl = process.env.REDIS_URL;

describe.skipIf(!redisUrl)("question expiry scheduler (Redis)", () => {
  it("runs the expiry sweep from a repeating job with the clock time", async () => {
    const run = vi.fn(async () => {});
    const scheduler = startQuestionExpiryScheduler({
      redisUrl: redisUrl!,
      keyPrefix: `test-${Date.now()}:`,
      run,
      now: () => new Date("2026-11-02T00:00:00.000Z"),
      tickMs: 100,
      log: { error: () => {} },
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalled(), { timeout: 5000 });
    expect(run).toHaveBeenCalledWith(new Date("2026-11-02T00:00:00.000Z"));
    await scheduler.stop();
  });
});
