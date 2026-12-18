import { describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { startAll } from "../src/runner";

// Week 1 in New York ends at 2026-03-09T04:00Z (DST starts on 03-08); schedule closes it at 00:00Z.
const BOUNDARY = new Date("2026-03-09T00:00:30.000Z");
const LOCAL_END = new Date("2026-03-09T04:00:00.000Z");

const event = (type: string, payload: object) =>
  ({
    id: `ev-${type}`,
    type,
    occurredAt: BOUNDARY.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

describe("deferred week close in the single process", () => {
  it("is applied by the owed-event tick once a zone west of UTC has ended the week", async () => {
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const store = new MemorySampleBudgetStore();
    let clock = BOUNDARY;
    const runner = await startAll(config, {
      ephemeralPorts: true,
      budget: {
        store,
        now: () => clock,
        readSettings: async () => ({ "calendar.time_zone": "America/New_York" }),
      },
    });
    try {
      await runner.publish(
        event("onboarding.step_completed", { step: "qa_templates", skipped: true }),
      );
      const record = (await store.find("u1"))!;
      record.cycle.state = "running";
      record.cycle.firstDay = "2026-03-02";
      record.cycle.weeks = 4;
      await runner.publish({
        ...event("week.closed", {
          weekId: "w1",
          firstDay: "2026-03-02",
          weekIndexInCycle: 1,
        }),
        id: "wc-1",
      });
      expect((await store.find("u1"))!.closedWeeks).toEqual([]);

      clock = LOCAL_END;
      await runner.runOwedEventRetryJob(LOCAL_END);

      expect((await store.find("u1"))!.closedWeeks).toMatchObject([{ weekIndex: 1 }]);
    } finally {
      await runner.stop();
    }
  });
});
