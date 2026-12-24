/**
 * MW-632 (#1476): `pnpm dev` runs notify's notice retries itself. This starts the real `main.ts`;
 * only the intervals are faked and the runner's call is watched.
 */
import { afterAll, describe, expect, it, vi } from "vitest";

const runNoticeRetries = vi.hoisted(() => ({ calls: 0 }));

vi.mock("../src/runner", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/runner")>();
  return {
    ...original,
    startAll: async (...args: Parameters<typeof original.startAll>) => {
      const runner = await original.startAll(...args);
      const run = runner.runNoticeRetries;
      runner.runNoticeRetries = () => {
        runNoticeRetries.calls += 1;
        return run();
      };
      return runner;
    },
  };
});

const env = {
  DEV_RUNNER_NO_NATS: "1",
  DEV_RUNNER_NO_REDIS: "1",
  DEV_RUNNER_EPHEMERAL_PORTS: "1",
  LOG_LEVEL: "silent",
  // Nothing of the developer's shell may turn the demo or another clock on.
  DEMO_LOGIN: "",
  DEMO_NOW: "",
  DEMO_CLOCK_START: "",
  E2E_SEED_SESSION: "",
  DATABASE_URL: "",
};

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("the dev runner process", () => {
  it("runs the notice retries every minute until shutdown", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const before = process.listeners("SIGINT");
    await import("../src/main");
    const added = process.listeners("SIGINT").filter((l) => !before.includes(l));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(runNoticeRetries.calls).toBe(1);

    added.forEach((listener) => listener("SIGINT"));
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
  }, 60_000);
});
