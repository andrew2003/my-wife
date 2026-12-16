import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createCycleApprover, createContractSignedHandler } from "../src/approval";
import { createReceiptHandler } from "../src/accounts";
import { createApp, MemorySampleBudgetStore } from "../src/index";
import { createOnboardingHandler, type SampleBudgetRecord } from "../src/onboarding";
import { buildOverview } from "../src/overview";
import type { TransactionRecord } from "../src/transactions";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00.000Z");
/** The time printed in the funding email; earlier than the moment it is processed. */
const BOOKED_AT = "2026-03-05T00:05:00.000Z";
const USER = "u1";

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
  hint?: string;
  direction?: "in" | "out";
  counterparty?: string | null;
}) =>
  event("receipt.parsed", `ev-${o.ref}`, {
    receiptId: `r-${o.ref}`,
    bankTransactionRef: o.ref,
    bankAccountHint: o.hint ?? "MAIN",
    direction: o.direction ?? "in",
    amountVnd: o.amount,
    currency: "VND",
    counterparty: o.counterparty ?? null,
    memo: o.memo,
    occurredAt: BOOKED_AT,
    source: "email",
    fxProvisional: false,
  });

async function awaitingFunds() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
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
  const app = await createApp(config, { store, now: () => NOW });
  const overview = async () => {
    const res = await app.inject({
      method: "GET",
      url: "/budget/overview",
      headers: { "x-user-id": USER },
    });
    const body = BudgetOverviewResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("no overview");
    return body.data;
  };
  const paid = transfers.filter((t) => t.requiredVnd > 0);
  const fund = async () => {
    for (const t of paid) {
      const code = record.accounts.find((a) => a.id === t.bankAccountId)!.code;
      await app.onReceiptParsed(
        receipt({
          ref: `f-${t.bankAccountId}`,
          memo: ` ${t.memo.toLowerCase()} thank you`,
          amount: t.requiredVnd,
          hint: code,
        }),
      );
    }
  };
  return { store, app, record: () => store.get(USER)!, paid, fund, overview };
}

describe("cycle funding in the overview", () => {
  it("lists each confirmed funding receipt once, as a matched incoming transaction", async () => {
    const s = await awaitingFunds();
    await s.fund();
    await s.fund();
    const data = await s.overview();
    expect(data.cycle.state).toBe("running");
    expect(data.transactions).toHaveLength(s.paid.length);
    for (const t of s.paid) {
      expect(data.transactions).toContainEqual({
        id: `funding-r-f-${t.bankAccountId}`,
        receiptId: `r-f-${t.bankAccountId}`,
        bankAccountId: t.bankAccountId,
        direction: "in",
        amountVnd: t.requiredVnd,
        occurredAt: BOOKED_AT,
        memo: expect.stringContaining("thank you"),
        counterparty: null,
        transactionType: "cycle_funding",
        reconciliationResult: "matched",
        categoryId: null,
        fundingCode: t.memo,
        plannedItemId: null,
        cycleId: data.cycle.id,
        weekIndex: 1,
        linkedTransactionId: null,
        adjustmentOf: null,
      });
    }
    // The receipt that opens the cycle is funding only: not booked again, not held as a leg.
    expect(s.record().transactions).toEqual([]);
    expect(s.record().pendingLegs).toEqual([]);
  });

  it("never counts funding as spending and reports it as money in", async () => {
    const s = await awaitingFunds();
    await s.fund();
    const data = await s.overview();
    const total = s.paid.reduce((sum, t) => sum + t.requiredVnd, 0);
    expect([data.todayInVnd, data.weekInVnd, data.cycleInVnd]).toEqual([total, total, total]);
    expect([data.todaySpentVnd, data.weekSpentVnd, data.cycleSpentVnd]).toEqual([0, 0, 0]);
    expect(data.categories.map((c) => c.cycleSpentVnd)).toEqual(data.categories.map(() => 0));
  });

  it("is listed while the cycle still waits for the other accounts", async () => {
    const s = await awaitingFunds();
    const [first] = s.paid;
    await s.app.onReceiptParsed(
      receipt({ ref: "one", memo: first!.memo, amount: first!.requiredVnd }),
    );
    const data = await s.overview();
    expect(data.transactions.map((t) => t.transactionType)).toEqual(["cycle_funding"]);
    expect(data.cycleInVnd).toBe(first!.requiredVnd);
  });

  it("audits the booked time and the funding code", async () => {
    const s = await awaitingFunds();
    await s.fund();
    const [first] = s.paid;
    const audit = s.record().audit.find((a) => a.action === "account_funded");
    expect(audit?.detail).toMatchObject({ occurredAt: BOOKED_AT, fundingCode: first!.memo });
  });

  it("ignores a receipt that is short of the required amount", async () => {
    const s = await awaitingFunds();
    const [first] = s.paid;
    await s.app.onReceiptParsed(
      receipt({ ref: "short", memo: first!.memo, amount: first!.requiredVnd - 1 }),
    );
    const data = await s.overview();
    expect(data.transactions).toEqual([]);
    expect(data.cycleInVnd).toBe(0);
  });
});

describe("money-in totals", () => {
  /** Wednesday of week 2 of a cycle that began on Monday 2 March. */
  const AT = new Date("2026-03-11T10:00:00.000Z");
  const TODAY = "2026-03-11T01:00:00.000Z";
  const THIS_WEEK = "2026-03-09T05:00:00.000Z";
  const LAST_WEEK = "2026-03-03T05:00:00.000Z";

  const txn = (over: Partial<TransactionRecord>): TransactionRecord => ({
    id: "t",
    cycleId: "c1",
    receiptId: "r",
    bankTransactionRef: "b",
    bankAccountId: "acc",
    direction: "in",
    amountVnd: 100_000,
    occurredAt: TODAY,
    memo: "m",
    counterparty: null,
    transactionType: "income",
    reconciliationResult: "matched",
    categoryId: null,
    announced: true,
    ...over,
  });

  const funding = (occurredAt: string, cycleId = "c1") => ({
    bankAccountId: "acc",
    bankTransactionRef: "f",
    receiptId: "rf",
    amountVnd: 100_000,
    occurredAt,
    memo: "MW-F-C01-MAIN",
    counterparty: null,
    fundingCode: "MW-F-C01-MAIN",
    cycleId,
  });

  const record = (over: Partial<SampleBudgetRecord>) =>
    ({
      cycle: { id: "c1", firstDay: "2026-03-02", weeks: 4, state: "running", sequence: 1 },
      accounts: [],
      categories: [],
      transactions: [],
      fundings: [],
      anomalies: [],
      limitAdjustments: [],
      ...over,
    }) as unknown as SampleBudgetRecord;

  const moneyIn = (r: SampleBudgetRecord, zone = "Asia/Ho_Chi_Minh") => {
    const { todayInVnd, weekInVnd, cycleInVnd } = buildOverview(r, AT, 1_000, zone);
    return [todayInVnd, weekInVnd, cycleInVnd];
  };

  it.each<[TransactionRecord["transactionType"], "in" | "out", number]>([
    ["income", "in", 100_000],
    ["debt_repayment_in", "in", 100_000],
    ["loan_in", "in", 100_000],
    ["penalty_payment", "in", 100_000],
    ["refund", "in", 0],
    ["internal_transfer", "in", 0],
    ["internal_transfer", "out", 0],
    ["planned_transfer", "out", 0],
  ])("%s (%s) adds %i", (transactionType, direction, expected) => {
    const r = record({ transactions: [txn({ transactionType, direction })] });
    expect(moneyIn(r)).toEqual([expected, expected, expected]);
  });

  it.each<[string, string, number[]]>([
    ["today", TODAY, [100_000, 100_000, 100_000]],
    ["earlier this week", THIS_WEEK, [0, 100_000, 100_000]],
    ["last week", LAST_WEEK, [0, 0, 100_000]],
  ])("a funding of %s", (_name, at, expected) => {
    expect(moneyIn(record({ fundings: [funding(at)] }))).toEqual(expected);
  });

  it("counts only the current cycle", () => {
    const r = record({
      fundings: [funding(TODAY, "c0")],
      transactions: [txn({ cycleId: "c0" })],
    });
    expect(moneyIn(r)).toEqual([0, 0, 0]);
  });

  it("takes today in the user's time zone", () => {
    // 20:00 UTC on 10 March is already 11 March in Vietnam.
    const r = record({ fundings: [funding("2026-03-10T20:00:00.000Z")] });
    expect(moneyIn(r)[0]).toBe(100_000);
    expect(moneyIn(r, "UTC")[0]).toBe(0);
  });
});
