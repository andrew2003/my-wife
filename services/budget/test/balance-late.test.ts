/**
 * A funding receipt or a sending-leg mail processed after the weekly balance check re-evaluates
 * the discrepancy it caused (MW-346, #892), and a funding split in two shows no false gap.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createCycleApprover, createContractSignedHandler } from "../src/approval";
import { createReceiptHandler } from "../src/accounts";
import { createApp, MemorySampleBudgetStore } from "../src/index";
import { createOnboardingHandler } from "../src/onboarding";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-08T10:00:00.000Z");
const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const BOOKED_AT = "2026-03-05T00:05:00.000Z";
const USER = "u1";
const START_VND = 10_000_000;

const event = (type: string, id: string, payload: object) =>
  ({
    id,
    type,
    occurredAt: NOW.toISOString(),
    userId: USER,
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const receipt = (o: {
  ref: string;
  memo: string;
  amount: number;
  hint: string;
  direction?: "in" | "out";
  at?: string;
}) =>
  event("receipt.parsed", `ev-${o.ref}`, {
    receiptId: `r-${o.ref}`,
    bankTransactionRef: o.ref,
    bankAccountHint: o.hint,
    direction: o.direction ?? "in",
    amountVnd: o.amount,
    currency: "VND",
    counterparty: null,
    memo: o.memo,
    occurredAt: o.at ?? BOOKED_AT,
    source: "email",
    fxProvisional: false,
  });

async function awaitingFunds() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const record = store.get(USER)!;
  await createContractSignedHandler({ store })(
    event("contract.signed", "s1", { contractId: "c1", cycleId: record.cycle.id, version: 1 }),
  );
  const confirm = createReceiptHandler({ store, now: () => NOW });
  for (const a of record.accounts) {
    await confirm(receipt({ ref: a.code, hint: a.code, memo: "", amount: 1000 }));
  }
  const requests: EventEnvelope[] = [];
  await createCycleApprover({ store, now: () => NOW, publish: (e) => void requests.push(e) })({
    userId: USER,
    cycleId: record.cycle.id,
    commitmentId: "c1",
  });
  const transfers = (requests[0] as EventEnvelope<"cycle.funds_requested">).payload.transfers;
  const published: EventEnvelope[] = [];
  const app = await createApp(config, {
    store,
    now: () => NOW,
    publish: (e) => void published.push(e),
  });
  const paid = transfers.find((t) => t.requiredVnd > 0)!;
  const account = record.accounts.find((a) => a.id === paid.bankAccountId)!;
  const other = record.accounts.find((a) => a.id !== paid.bankAccountId)!;
  const snapshot = (accountId: string, balanceVnd: number, takenAt: string) =>
    app.inject({
      method: "POST",
      url: "/budget/balance-snapshots",
      headers: { "x-user-id": USER },
      payload: { bankAccountId: accountId, balanceVnd, takenAt },
    });
  const ofType = (type: string) => published.filter((e) => e.type === type);
  const differences = () =>
    ofType("balance.discrepancy_found").map(
      (e) => (e.payload as { differenceVnd: number }).differenceVnd,
    );
  return { store, app, paid, account, other, snapshot, ofType, differences };
}

describe("a funding receipt that arrives after the balance check", () => {
  it("resolves the discrepancy it caused", async () => {
    const s = await awaitingFunds();
    await s.snapshot(s.account.id, START_VND, T0);
    await s.snapshot(s.account.id, START_VND + s.paid.requiredVnd, T1);
    expect(s.differences()).toEqual([s.paid.requiredVnd]);
    expect(s.ofType("anomaly.resolved")).toHaveLength(0);

    await s.app.onReceiptParsed(
      receipt({ ref: "f1", memo: s.paid.memo, amount: s.paid.requiredVnd, hint: s.account.code }),
    );

    expect(s.differences()).toEqual([s.paid.requiredVnd]);
    expect(s.ofType("anomaly.resolved")).toHaveLength(1);
    expect(s.ofType("anomaly.resolved")[0]!.payload).toMatchObject({
      anomalyId: s.ofType("balance.discrepancy_found")[0]!.id,
    });
    // A redelivery resolves nothing twice.
    await s.app.onReceiptParsed(
      receipt({ ref: "f1", memo: s.paid.memo, amount: s.paid.requiredVnd, hint: s.account.code }),
    );
    expect(s.ofType("anomaly.resolved")).toHaveLength(1);
  });

  it("reports a discrepancy that only the late mail makes visible", async () => {
    const s = await awaitingFunds();
    await s.snapshot(s.other.id, START_VND, T0);
    await s.snapshot(s.other.id, START_VND, T1);
    expect(s.differences()).toEqual([]);
    // The sending leg left `other` in the period, but its mail came after the check. The funding
    // it paid ties it to the ledger, which then shows money out that the balance still holds.
    await s.app.onReceiptParsed(
      receipt({ ref: "leg1", memo: "", amount: 300_000, hint: s.other.code, direction: "out" }),
    );
    await s.app.onReceiptParsed(
      receipt({ ref: "f1", memo: s.paid.memo, amount: 300_000, hint: s.account.code }),
    );
    expect(s.differences()).toEqual([300_000]);
    expect(s.ofType("balance.discrepancy_found")[0]!.payload).toMatchObject({
      bankAccountId: s.other.id,
      expectedVnd: START_VND - 300_000,
      actualVnd: START_VND,
    });
  });

  it("re-reports with the new difference when the gap changes but still exceeds", async () => {
    const s = await awaitingFunds();
    await s.snapshot(s.account.id, START_VND, T0);
    await s.snapshot(s.account.id, START_VND + s.paid.requiredVnd, T1);
    const half = Math.floor(s.paid.requiredVnd / 2);
    await s.app.onReceiptParsed(
      receipt({ ref: "f1", memo: s.paid.memo, amount: half, hint: s.account.code }),
    );
    expect(s.differences()).toEqual([s.paid.requiredVnd, s.paid.requiredVnd - half]);
    expect(s.ofType("anomaly.resolved")).toHaveLength(0);
  });
});

describe("a funding split in two receipts", () => {
  it("shows no discrepancy once both parts are in", async () => {
    const s = await awaitingFunds();
    const half = Math.floor(s.paid.requiredVnd / 2);
    await s.app.onReceiptParsed(
      receipt({ ref: "f1", memo: s.paid.memo, amount: half, hint: s.account.code }),
    );
    await s.app.onReceiptParsed(
      receipt({
        ref: "f2",
        memo: s.paid.memo,
        amount: s.paid.requiredVnd - half,
        hint: s.account.code,
      }),
    );
    expect(s.store.get(USER)!.fundings.map((f) => f.amountVnd)).toEqual([
      half,
      s.paid.requiredVnd - half,
    ]);
    await s.snapshot(s.account.id, START_VND, T0);
    await s.snapshot(s.account.id, START_VND + s.paid.requiredVnd, T1);
    expect(s.differences()).toEqual([]);
  });
});
