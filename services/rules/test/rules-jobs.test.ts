import { afterEach, describe, expect, it, vi } from "vitest";
import { createDrizzleStores } from "../src/drizzle-stores";
import { createProductionDeps } from "../src/production";
import { startRulesJobs } from "../src/jobs";
import { config } from "./fault-fixtures";

afterEach(() => vi.useRealTimers());

function deps(secretsMasterKey?: string) {
  return createProductionDeps({
    config: { ...config, secretsMasterKey },
    env: {},
    nats: { isClosed: () => false, publish: () => undefined } as never,
    stores: createDrizzleStores({} as never),
  });
}

describe("production evidence sealing", () => {
  it("seals evidence with the configured master key", () => {
    const key = Buffer.alloc(32, 7);
    expect(deps(key.toString("base64")).evidenceSealKey).toEqual(key);
  });
  it("leaves sealing off without a key", () => {
    expect(deps().evidenceSealKey).toBeUndefined();
  });
  it("rejects a key that is not 32 bytes", () => {
    expect(() => deps(Buffer.alloc(8).toString("base64"))).toThrow(/32 bytes/);
  });
});

describe("startRulesJobs", () => {
  it("runs the fault, trial and evidence purge jobs on every tick and stops", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T00:00:00Z"));
    const calls: string[] = [];
    const app = {
      runFaultJob: async () => void calls.push("fault"),
      runTrialJob: async () => void calls.push("trial"),
      runEvidencePurge: async () => {
        calls.push("purge");
        return 0;
      },
      log: { error: vi.fn() },
    };
    const jobs = startRulesJobs(app as never, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.sort()).toEqual(["fault", "purge", "trial"]);
    await jobs.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(3);
  });

  it("keeps the other jobs running when one fails, and skips a tick while one runs", async () => {
    vi.useFakeTimers();
    const error = vi.fn();
    let trialRuns = 0;
    const app = {
      runFaultJob: async () => {
        throw new Error("boom");
      },
      runTrialJob: async () => {
        trialRuns++;
        await new Promise((r) => setTimeout(r, 2500));
      },
      runEvidencePurge: async () => 0,
      log: { error },
    };
    const jobs = startRulesJobs(app as never, 1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(error).toHaveBeenCalled();
    expect(trialRuns).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(trialRuns).toBe(2);
    const stopped = jobs.stop();
    await vi.advanceTimersByTimeAsync(3000);
    await stopped;
  });
});
