import { describe, expect, it, vi } from "vitest";
import { runOnboardingConsumer, SCHEDULE_QUEUE_GROUP } from "../src/onboarding-consumer";

const good = {
  id: "0190a0a0-0000-7000-8000-0000000000aa",
  type: "onboarding.step_completed",
  schemaVersion: 1,
  occurredAt: "2026-12-17T01:00:00.000Z",
  userId: "0190a0a0-0000-7000-8000-000000000001",
  payload: { step: "qa_templates", skipped: true },
};

describe("onboarding consumer", () => {
  it("handles valid events in the schedule queue group and survives bad ones", async () => {
    const messages = ["not json", "{}", JSON.stringify(good), JSON.stringify(good)];
    const subscribe = vi.fn(() =>
      (async function* () {
        for (const m of messages) yield { string: () => m };
      })(),
    );
    const handler = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const log = { warn: vi.fn(), error: vi.fn() };
    await runOnboardingConsumer({ nats: { subscribe }, prefix: "p", handler, log });
    expect(subscribe).toHaveBeenCalledWith("p.onboarding.step_completed", {
      queue: SCHEDULE_QUEUE_GROUP,
    });
    expect(handler).toHaveBeenCalledTimes(2);
    // The unreadable message and the failed handler; the empty object is only warned about.
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
