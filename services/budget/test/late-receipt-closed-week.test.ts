/**
 * A receipt that arrives after its week closed, the cycle still running: the week is recomputed the
 * same way as after a category correction, whichever way the money is booked (#1564).
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { MemoryBalanceSnapshotStore } from "../src/balance-check";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const OPENED = new Date("2026-03-02T00:00:00.000Z");
const NOW = new Date("2026-03-18T01:00:00.000Z");
const FIRST_DAYS = ["2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23"];
const IN_WEEK1 = "2026-03-04T05:00:00.000Z";
const IN_WEEK3 = "2026-03-17T05:00:00.000Z";

/** A running cycle of four weeks; `first` allows 50,000 VND a week, `second` is roomy. */
async function setup() {
  const userId = "u1";
  let n = 0;
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => OPENED,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: OPENED.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get(userId)!;
  Object.assign(record.cycle, {
    state: "running",
    firstDay: FIRST_DAYS[0],
    weeks: 4,
    openedAt: OPENED.toISOString(),
  });
  record.plan = undefined;
  for (const c of record.categories) if (c.priority === "want") c.priority = "need";
  const variable = record.categories.filter((c) => c.kind === "variable");
  const first = variable[0]!;
  const second = variable[1]!;
  first.cycleLimitVnd = 200_000;
  second.cycleLimitVnd = 8_000_000;
  const spending = record.accounts.find((a) => a.kind === "spending")!;
  const published: EventEnvelope[] = [];
  const bus = { down: false };
  const app = createApp(config, {
    store,
    balances: new MemoryBalanceSnapshotStore(),
    now: () => NOW,
    publish: (e) => {
      if (bus.down) throw new Error("bus down");
      published.push(e);
    },
    readSettings: async () => ({}),
    isReceiptRejected: async () => false,
  });
  await app.ready();
  const headers = { "x-user-id": userId };
  const envelope = (type: string, id: string, payload: object) =>
    ({
      id,
      type,
      occurredAt: NOW.toISOString(),
      userId,
      schemaVersion: 1,
      payload,
    }) as unknown as EventEnvelope;
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers, payload });
  const close = createWeekClosedHandler({
    store,
    now: () => NOW,
    publish: () => undefined,
    readSettings: async () => ({}),
  });

  return {
    record,
    first,
    second,
    spending,
    published,
    bus,
    app,
    headers,
    post,
    async closeWeeks(upTo: number) {
      for (let week = 1; week <= upTo; week += 1) {
        const firstDay = FIRST_DAYS[week - 1]!;
        await close(
          envelope("week.closed", `wc-${week}`, {
            weekId: `w-${firstDay}`,
            firstDay,
            weekIndexInCycle: week,
          }),
        );
      }
    },
    receipt: (
      ref: string,
      amountVnd: number,
      occurredAt: string,
      o: { memo?: string; direction?: "in" | "out"; counterparty?: string } = {},
    ) =>
      app.onReceiptParsed(
        envelope("receipt.parsed", ref, {
          receiptId: ref,
          bankTransactionRef: ref,
          bankAccountHint: spending.code,
          direction: o.direction ?? "out",
          amountVnd,
          currency: "VND",
          counterparty: o.counterparty ?? null,
          memo: o.memo ?? first.shortCode,
          occurredAt,
          source: "email",
          fxProvisional: false,
        }),
      ),
    overspends: () =>
      record.overspends
        .filter((o) => o.categoryId === first.id)
        .map((o) => [o.weekIndex, o.excessVnd])
        .sort(),
    deductions: () =>
      record.limitAdjustments
        .filter((a) => a.categoryId === first.id)
        .map((a) => [a.weekIndex, a.deductionVnd])
        .sort(),
    detected: () =>
      published
        .filter((e) => e.type === "overspend.detected")
        .map((e) => e.payload as { weekIndex: number; excessVnd: number })
        .map((p) => [p.weekIndex, p.excessVnd]),
    recomputes: () => record.audit.filter((a) => a.action === "overspend_recomputed"),
  };
}

const CASES = [
  {
    name: "takes the category over its limit",
    earlierVnd: 0,
    lateVnd: 80_000,
    at: IN_WEEK1,
    overspends: [[1, 30_000]],
    deductions: [[2, 30_000]],
    detected: [[1, 30_000]],
  },
  {
    name: "raises an excess the week already had",
    earlierVnd: 70_000,
    lateVnd: 40_000,
    at: IN_WEEK1,
    overspends: [[1, 60_000]],
    // The week 1 excess of 60,000 leaves week 2 no limit; week 2 spends nothing.
    deductions: [[2, 60_000]],
    detected: [[1, 60_000]],
  },
  {
    name: "stays within the limit",
    earlierVnd: 0,
    lateVnd: 50_000,
    at: IN_WEEK1,
    overspends: [],
    deductions: [],
    detected: [],
  },
  {
    name: "belongs to a week that is still open",
    earlierVnd: 0,
    lateVnd: 80_000,
    at: IN_WEEK3,
    overspends: [],
    deductions: [],
    detected: [],
  },
];

describe("a late coded receipt in the running cycle", () => {
  it.each(CASES)("$name", async (c) => {
    const s = await setup();
    if (c.earlierVnd) await s.receipt("early", c.earlierVnd, IN_WEEK1);
    await s.closeWeeks(2);
    await s.receipt("late", c.lateVnd, c.at);

    expect(s.overspends()).toEqual(c.overspends);
    expect(s.deductions()).toEqual(c.deductions);
    expect(s.detected()).toEqual(c.detected);
    expect(s.recomputes()).toHaveLength(c.detected.length);
  });

  it.each(CASES)("ends like a category correction when it $name", async (c) => {
    const late = await setup();
    const corrected = await setup();
    for (const s of [late, corrected]) {
      if (c.earlierVnd) await s.receipt("early", c.earlierVnd, IN_WEEK1);
    }
    await corrected.receipt("late", c.lateVnd, c.at, { memo: corrected.second.shortCode });
    await late.closeWeeks(2);
    await corrected.closeWeeks(2);
    await late.receipt("late", c.lateVnd, c.at);
    const txn = corrected.record.transactions.find((t) => t.bankTransactionRef === "late")!;
    const res = await corrected.post(`/budget/transactions/${txn.id}/category`, {
      categoryId: corrected.first.id,
    });
    expect(res.statusCode).toBe(200);

    expect(late.overspends()).toEqual(corrected.overspends());
    expect(late.deductions()).toEqual(corrected.deductions());
  });

  it("sends the owed overspend when a failed publish is delivered again", async () => {
    const s = await setup();
    await s.closeWeeks(2);
    s.bus.down = true;
    await expect(s.receipt("late", 80_000, IN_WEEK1)).rejects.toThrow("bus down");
    s.bus.down = false;
    await s.receipt("late", 80_000, IN_WEEK1);
    await s.receipt("late", 80_000, IN_WEEK1);

    expect(s.record.transactions).toHaveLength(1);
    expect(s.detected()).toEqual([[1, 30_000]]);
    expect(s.recomputes()).toHaveLength(1);
  });
});

describe("other money booked late into a closed week", () => {
  it("lowers the excess when a refund of that week arrives", async () => {
    const s = await setup();
    await s.receipt("buy", 80_000, IN_WEEK1, { counterparty: "Shop A" });
    await s.closeWeeks(2);
    s.published.length = 0;
    await s.receipt("back", 80_000, IN_WEEK1, {
      direction: "in",
      counterparty: "Shop A",
      memo: "",
    });

    expect(s.overspends().filter(([, vnd]) => vnd! > 0)).toEqual([]);
    expect(s.deductions()).toEqual([]);
    expect(s.detected()).toEqual([[1, 0]]);
  });

  it("recomputes when the answer to a balance gap is booked into it", async () => {
    const s = await setup();
    const snapshot = (balanceVnd: number, takenAt: string) =>
      s.post("/budget/balance-snapshots", { bankAccountId: s.spending.id, balanceVnd, takenAt });
    await snapshot(1_000_000, OPENED.toISOString());
    await snapshot(920_000, IN_WEEK1);
    await s.closeWeeks(2);
    const overview = BudgetOverviewResponseSchema.parse(
      (await s.app.inject({ method: "GET", url: "/budget/overview", headers: s.headers })).json(),
    );
    if (!overview.ok) throw new Error("expected ok");
    const gap = overview.data.anomalies.find((a) => a.kind === "missing_receipt")!;
    const answered = await s.post(`/budget/anomalies/${gap.id}/balance-gap`, {
      target: "category",
      categoryId: s.first.id,
    });
    expect(answered.statusCode).toBe(200);

    expect(s.overspends()).toEqual([[1, 30_000]]);
    expect(s.deductions()).toEqual([[2, 30_000]]);
    expect(s.detected()).toEqual([[1, 30_000]]);
  });
});
