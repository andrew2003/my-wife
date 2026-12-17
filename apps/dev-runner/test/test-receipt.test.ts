import { afterEach, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { startAll, type Runner } from "../src/runner";

const USER = "0190a0a0-0000-7000-8000-0000000000f2";
const NOW = "2026-11-26T03:00:00.000Z";
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("receipt.test_read in the dev runner (#950)", () => {
  it("reaches budget and confirms the account", async () => {
    const store = new MemorySampleBudgetStore();
    const delivered: string[] = [];
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store, sampleAccounts: true },
      onDelivered: (service, e) => void delivered.push(`${service}:${e.type}`),
    });
    await runner.publish({
      id: "e0",
      type: "onboarding.step_completed",
      occurredAt: NOW,
      userId: USER,
      schemaVersion: 1,
      payload: { step: "qa_templates", skipped: true },
    } as EventEnvelope);
    const account = () => store.get(USER)!.accounts[0]!;

    await runner.publish({
      id: "e1",
      type: "receipt.test_read",
      occurredAt: NOW,
      userId: USER,
      schemaVersion: 1,
      payload: {
        receiptId: "r1",
        bankAccountId: account().id,
        bankAccountHint: account().code,
        sender: "bank",
      },
    } as EventEnvelope);

    expect(delivered).toContain("budget:receipt.test_read");
    expect(account().emailNotificationsConfirmed).toBe(true);
  });
});
