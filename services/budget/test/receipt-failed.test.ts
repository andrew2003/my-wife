/**
 * A receipt whose amount cannot be read or verified, once ingest has used up its retries
 * (`receipt.failed`), still shows in the anomaly inbox without an amount (#1001). Nothing is booked.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { RECEIPT_EVENT_TYPES } from "../src/receipt-stream";

const NOW = new Date("2026-03-08T01:00:00Z");
const headers = { "x-user-id": "u1" };

async function setup(state: "running" | "awaiting_funds") {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as unknown as EventEnvelope);
  const record = (await store.find("u1"))!;
  record.cycle.state = state;
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: () => undefined,
  });
  const failed = (receiptId: string, id = `ev-${receiptId}`) =>
    app.onReceiptFailed({
      id,
      type: "receipt.failed",
      occurredAt: NOW.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { receiptId, reason: "parse_error" },
    } as unknown as EventEnvelope);
  const anomalies = async () => {
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const parsed = BudgetOverviewResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    return parsed.data.anomalies;
  };
  return { app, store, failed, anomalies };
}

describe("receipt.failed", () => {
  it("is consumed durably with the other receipt events", () => {
    expect(RECEIPT_EVENT_TYPES).toContain("receipt.failed");
  });

  it.each(["running", "awaiting_funds"] as const)(
    "shows a receipt_failed anomaly with no amount while the cycle is %s",
    async (state) => {
      const s = await setup(state);
      await s.failed("r1");
      expect(await s.anomalies()).toEqual([
        { id: "held-r1", kind: "receipt_failed", subjectRef: "receipt:r1" },
      ]);
      expect((await s.store.find("u1"))!.transactions).toEqual([]);
      await s.app.close();
    },
  );

  it("lists a redelivered event once", async () => {
    const s = await setup("running");
    await s.failed("r1");
    await s.failed("r1", "ev-again");
    expect(await s.anomalies()).toHaveLength(1);
    await s.app.close();
  });

  it("keeps the failed kind when the receipt was already held as unknown", async () => {
    const s = await setup("running");
    const record = (await s.store.find("u1"))!;
    await s.store.holdReceipt(
      "u1",
      {
        receiptId: "r1",
        cycleId: record.cycle.id,
        cycleState: "running",
        heldAt: NOW.toISOString(),
      },
      NOW,
    );
    await s.failed("r1");
    expect(await s.anomalies()).toMatchObject([{ id: "held-r1", kind: "receipt_failed" }]);
    await s.app.close();
  });

  it("does nothing for a user without a budget", async () => {
    const s = await setup("running");
    await expect(
      s.app.onReceiptFailed({
        id: "e",
        type: "receipt.failed",
        occurredAt: NOW.toISOString(),
        userId: "nobody",
        schemaVersion: 1,
        payload: { receiptId: "r9", reason: "x" },
      } as unknown as EventEnvelope),
    ).resolves.toBeUndefined();
    await s.app.close();
  });
});
