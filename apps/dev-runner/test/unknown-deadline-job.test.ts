import { describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { startAll } from "../src/runner";

const NOW = new Date("2026-03-05T10:00:00Z");

const event = (type: string, payload: object) =>
  ({
    id: `ev-${type}`,
    type,
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

describe("unknown-deadline job in the single process (#1000)", () => {
  it("books an open unknown expense once its deadline has passed", async () => {
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const store = new MemorySampleBudgetStore();
    const events: EventEnvelope[] = [];
    const runner = await startAll(config, {
      ephemeralPorts: true,
      budget: {
        store,
        now: () => NOW,
        readSettings: async () => ({}),
        readReceipt: async () => ({
          bankTransactionRef: "FT-1",
          bankAccountHint: "MAIN",
          direction: "out",
          amountVnd: 80_000,
          occurredAt: NOW.toISOString(),
          memo: "x",
          counterparty: null,
        }),
      },
      onEvent: (e) => void events.push(e),
    });
    try {
      await runner.publish(
        event("onboarding.step_completed", { step: "qa_templates", skipped: true }),
      );
      (await store.find("u1"))!.cycle.state = "running";
      await runner.publish(
        event("receipt.unknown", { receiptId: "r1", templateFingerprint: "f", sender: "bank" }),
      );

      await runner.runUnknownDeadlineJob(new Date(NOW.getTime() + 48 * 3_600_000));

      expect((await store.find("u1"))!.transactions).toMatchObject([
        { receiptId: "r1", amountVnd: 80_000 },
      ]);
      expect(events.map((e) => e.type)).toContain("anomaly.resolved");
    } finally {
      await runner.stop();
    }
  });
});
