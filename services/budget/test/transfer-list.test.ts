import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { parseTlv } from "../src/transfer-qr";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { reconcilePlannedTransfer } from "../src/reconciliation";
import { matchTransferCode } from "../src/transfer-codes";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const headers = { "x-user-id": "u1" };

async function onboarded() {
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
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.plannedItems.push(
    {
      id: "p1",
      categoryId: record.categories[0]!.id,
      number: 1,
      amountVnd: 100_000,
      transferCode: "MW-C01W1-AN-01",
      status: "planned",
    },
    {
      id: "p2",
      categoryId: record.categories[0]!.id,
      number: 2,
      amountVnd: 250_000,
      transferCode: "MW-C01W1-AN-02",
      status: "matched",
    },
  );
  return { store, record };
}

const sign = (record: { cycle: { id: string } }, store: MemorySampleBudgetStore) =>
  store.recordSignedContract("u1", "c1", record.cycle.id);

type Row = {
  plannedItemId: string;
  transferCode: string;
  amountVnd: number;
  toleranceVnd: number;
  status: string;
  bankAccountId: string;
  qrPayload?: string;
};

describe("GET /budget/transfers", () => {
  it("lists each planned transfer with its code and a VietQR payload for a signed plan", async () => {
    const { store, record } = await onboarded();
    await sign(record, store);
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/budget/transfers", headers });
    expect(res.statusCode).toBe(200);
    const rows = res.json().data.transfers as Row[];
    expect(rows.map((r) => r.transferCode)).toEqual(["MW-C01W1-AN-01", "MW-C01W1-AN-02"]);
    const first = rows[0]!;
    const account = record.accounts.find((a) => a.id === first.bankAccountId)!;
    const tlv = parseTlv(first.qrPayload!);
    expect(tlv["54"]).toBe("100000");
    expect(parseTlv(tlv["62"]!)["08"]).toBe("MW-C01W1-AN-01");
    expect(parseTlv(parseTlv(tlv["38"]!)["01"]!)["01"]).toBe(account.accountNumber);
    // tolerance defaults: max(1% of 100000, minimum)
    expect(first.toleranceVnd).toBeGreaterThanOrEqual(0);
  });

  it("gives no QR to a transfer that is already matched", async () => {
    const { store, record } = await onboarded();
    await sign(record, store);
    const app = await createApp(config, { store, now: () => NOW });
    const rows = (await app.inject({ method: "GET", url: "/budget/transfers", headers })).json()
      .data.transfers as Row[];
    expect(rows[1]!.status).toBe("matched");
    expect(rows[1]!.qrPayload).toBeUndefined();
  });

  it("uses the injected destination and the tolerance settings", async () => {
    const { store, record } = await onboarded();
    await sign(record, store);
    const app = await createApp(config, {
      store,
      now: () => NOW,
      readSettings: async () => ({ "budget.tolerance_percent": 10, "budget.tolerance_min_vnd": 0 }),
      readBankDestination: async () => ({ bankBin: "970436", accountNumber: "0011001234" }),
    });
    const rows = (await app.inject({ method: "GET", url: "/budget/transfers", headers })).json()
      .data.transfers as Row[];
    expect(rows[0]!.toleranceVnd).toBe(10_000);
    const tlv = parseTlv(rows[0]!.qrPayload!);
    expect(parseTlv(parseTlv(tlv["38"]!)["01"]!)).toMatchObject({
      "00": "970436",
      "01": "0011001234",
    });
  });

  it("refuses an unsigned plan", async () => {
    const { store } = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/budget/transfers", headers });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("budget.plan_not_signed");
  });

  it("needs a user and a cycle", async () => {
    const { store } = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    expect((await app.inject({ method: "GET", url: "/budget/transfers" })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/budget/transfers",
          headers: { "x-user-id": "zz" },
        })
      ).statusCode,
    ).toBe(404);
  });
});

// Spec 10 section 4: matched iff abs(actual - planned) <= max(planned * percent / 100, min).
describe("coded planned transfer within tolerance (spec 10 section 4)", () => {
  const tol = { percent: 5, minVnd: 10_000 };
  const rows = [
    { name: "exact", planned: 1_000_000, actual: 1_000_000, expected: "matched" },
    { name: "at upper bound", planned: 1_000_000, actual: 1_050_000, expected: "matched" },
    { name: "at lower bound", planned: 1_000_000, actual: 950_000, expected: "matched" },
    {
      name: "one over upper bound",
      planned: 1_000_000,
      actual: 1_050_001,
      expected: "amount_mismatch",
    },
    {
      name: "one under lower bound",
      planned: 1_000_000,
      actual: 949_999,
      expected: "amount_mismatch",
    },
    {
      name: "minimum applies to a small amount",
      planned: 100_000,
      actual: 110_000,
      expected: "matched",
    },
    {
      name: "just over the minimum",
      planned: 100_000,
      actual: 110_001,
      expected: "amount_mismatch",
    },
  ] as const;
  it.each(rows)("$name", ({ planned, actual, expected }) => {
    expect(
      reconcilePlannedTransfer({
        plannedVnd: planned,
        amountVnd: actual,
        tolerance: tol,
        payingAccountId: "a",
        categoryAccountId: "a",
      }),
    ).toBe(expected);
  });

  const memos = [
    { memo: "MW-C01W1-AN-01", expected: "MW-C01W1-AN-01" },
    { memo: "mw c01w1 an 01 thanks", expected: "MW-C01W1-AN-01" },
    { memo: "MWC01W1AN02", expected: "MW-C01W1-AN-02" },
    { memo: "lunch", expected: null },
  ];
  it.each(memos)("memo '$memo' resolves to $expected", ({ memo, expected }) => {
    expect(matchTransferCode(memo, ["MW-C01W1-AN-01", "MW-C01W1-AN-02"])).toBe(expected);
  });
});
