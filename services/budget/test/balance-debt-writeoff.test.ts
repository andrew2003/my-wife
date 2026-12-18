/** A debt write-off books an expense but moves no money, so the balance check ignores it (#942). */
import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import {
  createBalanceCheck,
  evaluateBalance,
  MemoryBalanceSnapshotStore,
} from "../src/balance-check";
import type { TransactionRecord } from "../src/transactions";

const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const DURING = "2026-03-05T00:00:00.000Z";
const NOW = new Date("2026-03-08T01:00:00Z");

const out = (amountVnd: number, bankTransactionRef: string, bankAccountId = "acc") => ({
  direction: "out" as const,
  amountVnd,
  occurredAt: DURING,
  bankAccountId,
  bankTransactionRef,
});

describe("evaluateBalance with debt write-offs (pure)", () => {
  const cases = [
    {
      name: "a write-off alone explains nothing and shows no gap",
      txns: [out(300_000, "debt-write-off-d1")],
      actual: 1_000_000,
      expected: { expectedVnd: 1_000_000, differenceVnd: 0, exceeds: false },
    },
    {
      name: "a real loan_out-like bank outflow still counts",
      txns: [out(300_000, "FT123")],
      actual: 700_000,
      expected: { expectedVnd: 700_000, differenceVnd: 0, exceeds: false },
    },
    {
      name: "write-off beside a real outflow counts only the real one",
      txns: [out(300_000, "debt-write-off-d1"), out(200_000, "FT123")],
      actual: 800_000,
      expected: { expectedVnd: 800_000, differenceVnd: 0, exceeds: false },
    },
  ];
  it.each(cases)("$name", ({ txns, actual, expected }) => {
    expect(
      evaluateBalance({
        bankAccountId: "acc",
        previous: { balanceVnd: 1_000_000, takenAt: T0 },
        actual: { balanceVnd: actual, takenAt: T1 },
        transactions: txns,
        toleranceVnd: 0,
      }),
    ).toEqual(expected);
  });
});

describe("weekly balance check with a written-off debt", () => {
  it("finds no discrepancy and publishes nothing when the same balance is entered again", async () => {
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
    const record = store.get("u1")!;
    const accountId = record.accounts[0]!.id;
    const published: EventEnvelope[] = [];
    const check = createBalanceCheck({
      store,
      snapshots: new MemoryBalanceSnapshotStore(),
      publish: (e) => void published.push(e),
      readSettings: async () => ({}),
    });
    await check.run("u1", [{ bankAccountId: accountId, balanceVnd: 1_000_000, takenAt: T0 }], NOW);
    record.transactions.push({
      ...out(300_000, "debt-write-off-d1", accountId),
      receiptId: "debt:d1",
      transactionType: "loan_out",
      reconciliationResult: "adjusted",
    } as unknown as TransactionRecord);
    const result = await check.run(
      "u1",
      [{ bankAccountId: accountId, balanceVnd: 1_000_000, takenAt: T1 }],
      NOW,
    );
    expect(result.discrepancies).toBe(0);
    expect(published.filter((e) => e.type === "balance.discrepancy_found")).toHaveLength(0);
  });
});
