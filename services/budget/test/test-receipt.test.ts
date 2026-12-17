import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const NOW = new Date("2026-03-03T08:00:00Z");

async function wired() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  for (const userId of ["u1", "u2"]) {
    await createOnboardingHandler({
      sampleAccounts: true,
      store,
      locale: "en",
      now: () => NOW,
      newId: () => `${userId}-id-${++n}`,
      publish: () => undefined,
    })({
      id: `onboarding-${userId}`,
      type: "onboarding.step_completed",
      occurredAt: NOW.toISOString(),
      userId,
      schemaVersion: 1,
      payload: { step: "qa_templates", skipped: true },
    } as EventEnvelope);
  }
  // A running cycle is the one state in which a receipt would be booked.
  store.get("u1")!.cycle.state = "running";
  const published: EventEnvelope[] = [];
  const app = await createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    store,
    now: () => NOW,
    publish: (e) => void published.push(e),
  });
  const account = (userId = "u1") => store.get(userId)!.accounts[0]!;
  return { store, app, published, account };
}

const testRead = (bankAccountId: string, userId = "u1"): EventEnvelope =>
  ({
    id: "ev-test-read",
    type: "receipt.test_read",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { receiptId: "r1", bankAccountId, bankAccountHint: "MAIN", sender: "bank" },
  }) as EventEnvelope;

describe("receipt.test_read consumer (#950)", () => {
  it("confirms the account, audits the test receipt and books nothing", async () => {
    const s = await wired();
    const before = structuredClone(s.store.get("u1")!);

    await s.app.onTestRead(testRead(s.account().id));

    const after = s.store.get("u1")!;
    expect(s.account().emailNotificationsConfirmed).toBe(true);
    expect(after.accounts.filter((a) => a.emailNotificationsConfirmed)).toHaveLength(1);
    expect(after.audit.slice(before.audit.length)).toEqual([
      {
        at: NOW.toISOString(),
        userId: "u1",
        action: "test_receipt_recorded",
        detail: { accountId: s.account().id, receiptId: "r1" },
      },
      {
        at: NOW.toISOString(),
        userId: "u1",
        action: "account_email_confirmed",
        detail: { accountId: s.account().id, receiptId: "r1" },
      },
    ]);
    expect(after.transactions).toEqual(before.transactions);
    expect(after.fundings).toEqual(before.fundings);
    expect(after.pendingLegs).toEqual(before.pendingLegs);
    expect(s.published).toEqual([]);
  });

  it("changes nothing on a second delivery of the same event", async () => {
    const s = await wired();
    await s.app.onTestRead(testRead(s.account().id));
    const before = structuredClone(s.store.get("u1")!);

    await s.app.onTestRead(testRead(s.account().id));

    expect(s.store.get("u1")).toEqual(before);
  });

  it("changes nothing for an account id of another user or an unknown user", async () => {
    const s = await wired();
    const before = structuredClone([s.store.get("u1"), s.store.get("u2")]);

    await s.app.onTestRead(testRead(s.account("u2").id, "u1"));
    await s.app.onTestRead(testRead(s.account("u1").id, "u2"));
    await s.app.onTestRead(testRead(s.account("u1").id, "nobody"));

    expect([s.store.get("u1"), s.store.get("u2")]).toEqual(before);
  });
});
