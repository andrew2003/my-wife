import { afterEach, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { MemoryIngestStore } from "@my-wife/ingest";
import { startAll, type Runner } from "../src/runner";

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

const facts = {
  bankTransactionRef: "FT-77",
  bankAccountHint: "MAIN",
  direction: "out" as const,
  amountVnd: 80_000,
  occurredAt: NOW.toISOString(),
  memo: "coffee",
  counterparty: null,
  currency: "VND",
};

describe("receipt read and rejection check in the single process (MW-425)", () => {
  let runner: Runner | undefined;
  afterEach(async () => {
    await runner?.stop();
    runner = undefined;
  });

  async function setup(rejected: boolean) {
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const store = new MemorySampleBudgetStore();
    const receipts = new MemoryIngestStore();
    await receipts.save({
      id: "r1",
      userId: "u1",
      state: rejected ? "needs_confirmation" : "parsed",
      messageId: null,
      sender: null,
      sizeBytes: 0,
      receivedAt: NOW.toISOString(),
      dkimResult: "pass",
      fields: facts,
      ...(rejected ? { rejectReason: "user_rejected" } : {}),
    });
    // No `readReceipt` or `isReceiptRejected` override: the runner must wire both to ingest.
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store, now: () => NOW, readSettings: async () => ({}) },
      ingest: { store: receipts, now: () => NOW },
    });
    await runner.publish(
      event("onboarding.step_completed", { step: "qa_templates", skipped: true }),
    );
    (await store.find("u1"))!.cycle.state = "running";
    await runner.publish(
      event("receipt.unknown", { receiptId: "r1", templateFingerprint: "f", sender: "bank" }),
    );
    return { store, runner };
  }

  it("opens an unknown expense from a receipt with readable facts", async () => {
    const { store, runner: r } = await setup(false);
    await r.runUnknownDeadlineJob(new Date(NOW.getTime() + 48 * 3_600_000));
    expect((await store.find("u1"))!.transactions).toMatchObject([
      { receiptId: "r1", amountVnd: 80_000 },
    ]);
  });

  it("never books a receipt the user rejected", async () => {
    const { store, runner: r } = await setup(true);
    await r.runUnknownDeadlineJob(new Date(NOW.getTime() + 48 * 3_600_000));
    expect((await store.find("u1"))!.transactions).toEqual([]);
  });
});
