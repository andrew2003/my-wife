import { describe, expect, it, vi } from "vitest";
import { SimClock } from "@my-wife/test-kit";
import { mountBudgetTick, type Runner } from "../src/runner";

const MIN = 60_000;

const fakeRunner = (calls: string[], failRetry = false) =>
  ({
    runOwedEventRetryJob: async (now: Date) => {
      calls.push(`retry@${now.toISOString()}`);
      if (failRetry) throw new Error("boom");
    },
    runCycleCloseJob: async (now: Date) => {
      calls.push(`close@${now.toISOString()}`);
    },
  }) as unknown as Runner;

describe("budget tick of the dev runner", () => {
  it("retries owed events and deferred week closes, then closes cycles, each tick with now", async () => {
    const clock = new SimClock("2026-03-09T00:00:00.000Z");
    const calls: string[] = [];
    mountBudgetTick(fakeRunner(calls), clock, MIN, () => {});
    await clock.advanceBy(2 * MIN);
    expect(calls).toEqual([
      "retry@2026-03-09T00:01:00.000Z",
      "close@2026-03-09T00:01:00.000Z",
      "retry@2026-03-09T00:02:00.000Z",
      "close@2026-03-09T00:02:00.000Z",
    ]);
  });

  it("reports a failed retry and keeps ticking, as budget main does", async () => {
    const clock = new SimClock("2026-03-09T00:00:00.000Z");
    const calls: string[] = [];
    const onError = vi.fn();
    mountBudgetTick(fakeRunner(calls, true), clock, MIN, onError);
    await clock.advanceBy(2 * MIN);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(calls.filter((c) => c.startsWith("retry"))).toHaveLength(2);
  });
});
