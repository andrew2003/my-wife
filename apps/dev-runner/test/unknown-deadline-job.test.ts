import { describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { startAll } from "../src/runner";

const NOW = new Date("2026-03-05T10:00:00Z");

describe("unknown-deadline job in the single process (#1000)", () => {
  it("is exposed by the runner and safe to run without any budget", async () => {
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const events: EventEnvelope[] = [];
    const runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store: new MemorySampleBudgetStore() },
      onEvent: (e) => void events.push(e),
    });
    try {
      await runner.runUnknownDeadlineJob(NOW);
      expect(events).toEqual([]);
    } finally {
      await runner.stop();
    }
  });
});
