/**
 * The receipt behind an answered balance gap arrives after the answer: the money is counted once,
 * by a reversing entry for the answer (MW-673, #1558).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { MemoryBalanceSnapshotStore, type BalanceSnapshotStore } from "../src/balance-check";
import { openBudgetStore } from "../src/drizzle-ledger";
import { planGapReversals } from "../src/gap-reversals";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetStore,
} from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";
import type { TransactionRecord } from "../src/transactions";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-23T01:00:00.000Z");
const OPENED = new Date("2026-03-01T00:00:00.000Z");
const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-06T00:00:00.000Z";
const T2 = "2026-03-15T00:00:00.000Z";
const WEEK1 = "2026-03-05T00:00:00.000Z";
const WEEK2 = "2026-03-10T00:00:00.000Z";
const START = 1_000_000;

interface Persisted {
  store: SampleBudgetStore;
  balances: BalanceSnapshotStore;
}

async function openCycle(store: SampleBudgetStore, userId: string) {
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => OPENED,
    newId: () => `${userId}-id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: OPENED.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const { cycle } = (await store.find(userId))!;
  await store.approveDraft(userId, cycle.id, "contract-1", OPENED);
  await store.openIfFunded(userId, cycle.id, [], OPENED);
  const { accounts } = (await store.find(userId))!;
  const spending = accounts.find((a) => a.kind === "spending")!;
  return { spending, other: accounts.find((a) => a.id !== spending.id)! };
}

async function service(userId: string, persisted: Persisted, opened = false) {
  const accounts = opened
    ? await persisted.store.find(userId).then((r) => ({
        spending: r!.accounts.find((a) => a.kind === "spending")!,
        other: r!.accounts.find((a) => a.kind !== "spending")!,
      }))
    : await openCycle(persisted.store, userId);
  const { spending, other } = accounts;
  const published: EventEnvelope[] = [];
  const app = createApp(config, {
    ...persisted,
    now: () => NOW,
    publish: (e) => void published.push(e),
    readReceipt: async (_user, receiptId) => ({
      receiptId,
      bankTransactionRef: `FT-${userId}-${receiptId}`,
      bankAccountHint: spending.code,
      direction: "out",
      amountVnd: 75_000,
      counterparty: null,
      memo: "",
      occurredAt: WEEK1,
    }),
    isReceiptRejected: async () => false,
  });
  await app.ready();
  const headers = { "x-user-id": userId };
  const envelope = (type: string, id: string, payload: object) =>
    ({
      id: `${userId}-${id}`,
      type,
      occurredAt: NOW.toISOString(),
      userId,
      schemaVersion: 1,
      payload,
    }) as unknown as EventEnvelope;
  const record = async () => (await persisted.store.find(userId))!;
  return {
    userId,
    spending,
    other,
    published,
    record,
    close: () => app.close(),
    post: (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload }),
    snapshot: (balanceVnd: number, takenAt: string, account = spending) =>
      app.inject({
        method: "POST",
        url: "/budget/balance-snapshots",
        headers,
        payload: { bankAccountId: account.id, balanceVnd, takenAt },
      }),
    receipt: (
      ref: string,
      amountVnd: number,
      occurredAt: string,
      account = spending,
      memo = "AN",
    ) =>
      app.onReceiptParsed(
        envelope("receipt.parsed", ref, {
          receiptId: ref,
          bankTransactionRef: `FT-${userId}-${ref}`,
          bankAccountHint: account.code,
          direction: "out",
          amountVnd,
          currency: "VND",
          counterparty: null,
          memo,
          occurredAt,
          source: "email",
          fxProvisional: false,
        }),
      ),
    unknownReceipt: (receiptId: string) =>
      app.onReceiptUnknown(
        envelope("receipt.unknown", receiptId, { receiptId, reason: "unknown_template" }),
      ),
    gaps: async () => {
      const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
      const body = BudgetOverviewResponseSchema.parse(res.json());
      if (!body.ok) throw new Error("expected ok");
      return body.data.anomalies.flatMap((a) =>
        a.kind === "missing_receipt" ? [{ id: a.id, ...a.missingReceipt! }] : [],
      );
    },
    /** Answers the oldest open gap. */
    async answer(categoryId?: string) {
      const [gap] = await this.gaps();
      const res = await app.inject({
        method: "POST",
        url: `/budget/anomalies/${gap!.id}/balance-gap`,
        headers,
        payload: categoryId ? { target: "category", categoryId } : { target: "bank_fee" },
      });
      expect(res.statusCode).toBe(200);
    },
    /** Money the ledger counts as spent: outgoing entries less what was returned or reversed. */
    spentVnd: async () =>
      (await record()).transactions.reduce(
        (sum, t) => sum + (t.direction === "out" ? t.amountVnd : -(t.restoredVnd ?? 0)),
        0,
      ),
    reversals: async () =>
      (await record()).transactions.filter((t) =>
        t.bankTransactionRef.startsWith("balance-gap-reversal:"),
      ),
  };
}
type Service = Awaited<ReturnType<typeof service>>;

interface Case {
  name: string;
  run: (s: Service) => Promise<unknown>;
  spentVnd: number;
  reversedVnd: number[];
}

/** One gap of 75,000 VND in the first period, answered. */
async function answeredGap(s: Service) {
  await s.snapshot(START, T0);
  await s.snapshot(START - 75_000, T1);
  await s.answer();
}

const CASES: Case[] = [
  {
    name: "counts the money once when the receipt equals the gap",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("late", 75_000, WEEK1);
    },
    spentVnd: 75_000,
    reversedVnd: [75_000],
  },
  {
    name: "reverses only the part a smaller receipt explains",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("late", 25_000, WEEK1);
    },
    spentVnd: 75_000,
    reversedVnd: [25_000],
  },
  {
    name: "reverses no more than the answer for a larger receipt",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("late", 100_000, WEEK1);
    },
    spentVnd: 100_000,
    reversedVnd: [75_000],
  },
  {
    name: "reverses step by step as several receipts arrive",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("late-1", 25_000, WEEK1);
      await s.receipt("late-2", 50_000, WEEK1);
    },
    spentVnd: 75_000,
    reversedVnd: [25_000, 50_000],
  },
  {
    name: "reverses once when the receipt is delivered twice",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("late", 75_000, WEEK1);
      await s.receipt("late", 75_000, WEEK1);
    },
    spentVnd: 75_000,
    reversedVnd: [75_000],
  },
  {
    name: "reverses only the answer of the period the receipt belongs to",
    run: async (s) => {
      await answeredGap(s);
      await s.snapshot(START - 105_000, T2);
      await s.answer();
      await s.receipt("late", 30_000, WEEK2);
    },
    spentVnd: 105_000,
    reversedVnd: [30_000],
  },
  {
    name: "leaves the answer alone for a receipt of another account",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("late", 75_000, WEEK1, s.other);
    },
    spentVnd: 150_000,
    reversedVnd: [],
  },
  {
    name: "leaves the answer alone for a receipt after the period",
    run: async (s) => {
      await answeredGap(s);
      await s.receipt("new", 75_000, WEEK2);
    },
    spentVnd: 150_000,
    reversedVnd: [],
  },
  {
    name: "reverses when an unknown receipt is booked by the answer to its question",
    run: async (s) => {
      await answeredGap(s);
      await s.unknownReceipt("asked");
      expect(await s.reversals()).toEqual([]);
      const { anomalies, categories } = await s.record();
      const res = await s.post(`/budget/anomalies/${anomalies[0]!.id}/category`, {
        categoryId: categories.find((c) => c.kind === "variable")!.id,
      });
      expect(res.statusCode).toBe(200);
    },
    spentVnd: 75_000,
    reversedVnd: [75_000],
  },
  {
    name: "keeps the answer when a receipt counted before the answer is booked",
    run: async (s) => {
      await s.snapshot(START, T0);
      await s.unknownReceipt("asked");
      await s.snapshot(START - 150_000, T1);
      await s.answer();
      const { anomalies, categories } = await s.record();
      await s.post(`/budget/anomalies/${anomalies[0]!.id}/category`, {
        categoryId: categories.find((c) => c.kind === "variable")!.id,
      });
    },
    spentVnd: 150_000,
    reversedVnd: [],
  },
];

function criteria(prefix: string, open: () => Promise<Persisted>) {
  it.each(CASES.map((c, i) => ({ ...c, key: `${prefix}-${i}` })))(
    "$name",
    async ({ key, run, spentVnd, reversedVnd }) => {
      const s = await service(key, await open());
      await run(s);
      const reversals = await s.reversals();
      expect(reversals.map((t) => t.restoredVnd)).toEqual(reversedVnd);
      expect(await s.spentVnd()).toBe(spentVnd);
      expect(await s.gaps()).toEqual([]);
      const audit = (await s.record()).audit.filter((a) => a.action === "balance_gap_reversed");
      expect(audit.map((a) => a.detail.amountVnd)).toEqual(reversedVnd);
      expect(
        s.published.filter((e) => e.type === "txn.recorded" && e.id.includes("gap-reversal")),
      ).toHaveLength(reversedVnd.length);
      await s.close();
    },
  );

  it("counts the money once when the receipt arrives after a restart", async () => {
    const userId = `${prefix}-restart`;
    const first = await service(userId, await open());
    await answeredGap(first);
    await first.close();
    const restarted = await service(userId, await open(), true);
    await restarted.receipt("late", 75_000, WEEK1);
    await restarted.close();
    const again = await service(userId, await open(), true);
    await again.receipt("late", 75_000, WEEK1);
    expect(await again.spentVnd()).toBe(75_000);
    expect(await again.reversals()).toHaveLength(1);
    await again.close();
  });

  it("reverses on a redelivery when the process stopped after booking the receipt", async () => {
    const persisted = await open();
    let fail = false;
    const store = new Proxy(persisted.store, {
      get: (target, name) =>
        name === "reverseGapAnswers" && fail
          ? async () => {
              throw new Error("stopped");
            }
          : Reflect.get(target, name).bind(target),
    });
    const s = await service(`${prefix}-stopped`, { store, balances: persisted.balances });
    await answeredGap(s);
    fail = true;
    await expect(s.receipt("late", 75_000, WEEK1)).rejects.toThrow("stopped");
    fail = false;
    await s.receipt("late", 75_000, WEEK1);
    expect(await s.spentVnd()).toBe(75_000);
    expect(await s.reversals()).toHaveLength(1);
    await s.close();
  });
}

describe("a receipt after the answer to its balance gap", () => {
  const memory = () => {
    const persisted = {
      store: new MemorySampleBudgetStore(),
      balances: new MemoryBalanceSnapshotStore(),
    };
    return async () => persisted;
  };
  criteria("mem", memory());

  /** A gap answered to a category whose week 1 then closes over its limit. */
  async function overspentByAnswer(userId: string) {
    const store = new MemorySampleBudgetStore();
    const s = await service(userId, { store, balances: new MemoryBalanceSnapshotStore() });
    const record = store.get(userId)!;
    const [category, second] = record.categories.filter((c) => c.kind === "variable");
    category!.cycleLimitVnd = 200_000;
    second!.cycleLimitVnd = 2_000_000;
    await s.snapshot(START, T0);
    await s.snapshot(START - 75_000, T1);
    await s.answer(category!.id);
    const { firstDay } = record.cycle;
    await createWeekClosedHandler({
      store,
      now: () => NOW,
      publish: () => undefined,
      readSettings: async () => ({}),
    })({
      id: `${userId}-wc`,
      type: "week.closed",
      occurredAt: NOW.toISOString(),
      userId,
      schemaVersion: 1,
      payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: 1 },
    } as unknown as EventEnvelope);
    return { s, store, category: category!, second: second! };
  }

  it("removes the deduction a closed week took for the answer", async () => {
    const { s, category, second } = await overspentByAnswer("mem-week");
    expect((await s.record()).overspends.map((o) => o.categoryId)).toEqual([category.id]);
    s.published.length = 0;
    await s.receipt("late", 75_000, WEEK1, s.spending, second.shortCode);
    expect(s.published.filter((e) => e.type === "overspend.detected")).toMatchObject([
      { payload: { categoryId: category.id, excessVnd: 0 } },
    ]);
    const after = await s.record();
    expect(after.overspends).toEqual([]);
    expect(after.limitAdjustments).toEqual([]);
    expect(after.audit.filter((a) => a.action === "overspend_recomputed")).toHaveLength(1);
    expect(await s.spentVnd()).toBe(75_000);
    await s.close();
  });

  it("raises no new overspend when an ended cycle gets the receipt of the answer", async () => {
    const { s, store, category } = await overspentByAnswer("mem-ended");
    store.get("mem-ended")!.cycle.state = "closing";
    const before = structuredClone((await s.record()).overspends);
    s.published.length = 0;
    await s.receipt("late", 75_000, WEEK1, s.spending, category.shortCode);
    expect(await s.spentVnd()).toBe(75_000);
    expect((await s.record()).overspends.map((o) => o.excessVnd)).toEqual(
      before.map((o) => o.excessVnd),
    );
    expect(s.published.filter((e) => e.type === "overspend.detected")).toEqual([]);
    await s.close();
  });
});

describe("planGapReversals", () => {
  const entry = (over: Partial<TransactionRecord>): TransactionRecord => ({
    id: "t",
    cycleId: "c",
    receiptId: "r",
    bankTransactionRef: "ref",
    bankAccountId: "a",
    direction: "out",
    amountVnd: 0,
    occurredAt: WEEK1,
    memo: "",
    counterparty: null,
    transactionType: "unknown",
    reconciliationResult: "unknown",
    categoryId: "cat",
    announced: true,
    ...over,
  });
  const answer = (pendingVnd = 0) =>
    entry({
      id: "answer",
      bankTransactionRef: "balance-gap:x:75000",
      amountVnd: 75_000,
      occurredAt: T1,
      balanceGap: {
        previousAt: T0,
        previousVnd: START,
        actualVnd: START - 75_000 - pendingVnd,
        pending: pendingVnd
          ? [{ ref: "held", bankAccountId: "a", amountVnd: pendingVnd, occurredAt: WEEK1 }]
          : [],
      },
    });
  const out = (amountVnd: number, ref = "late") =>
    entry({ id: ref, bankTransactionRef: ref, amountVnd });

  it.each([
    { name: "nothing booked", txns: [answer()], reversed: [] },
    { name: "a receipt of 1 VND", txns: [answer(), out(1)], reversed: [1] },
    { name: "the whole gap", txns: [answer(), out(75_000)], reversed: [75_000] },
    { name: "more than the gap", txns: [answer(), out(200_000)], reversed: [75_000] },
    {
      name: "money that came in and was booked too",
      txns: [
        answer(),
        out(30_000),
        entry({ id: "in", bankTransactionRef: "in", direction: "in", amountVnd: 30_000 }),
      ],
      reversed: [],
    },
    {
      name: "a held receipt counted at the answer, still unbooked, and a late one",
      txns: [answer(50_000), out(75_000)],
      reversed: [75_000],
    },
    {
      name: "the held receipt counted at the answer, now booked",
      txns: [answer(50_000), out(50_000, "held")],
      reversed: [],
    },
  ])("$name", ({ txns, reversed }) => {
    const planned = planGapReversals({ transactions: txns, fundings: [] });
    expect(planned.map((p) => p.amountVnd)).toEqual(reversed);
  });
});

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("a receipt after the answer to its balance gap (PostgreSQL)", () => {
  const closers: (() => Promise<void>)[] = [];
  const open = async () => {
    const opened = await openBudgetStore(url!);
    closers.push(opened.close);
    return { store: opened.store, balances: opened.balances };
  };
  beforeAll(async () => {
    await open();
    const handle = createDb(url!);
    try {
      for (const table of ["ledger", "ledger_audit", "balance_snapshot", "balance_period"]) {
        await handle.db.execute(
          sql`DELETE FROM ${sql.raw(`budget.${table}`)} WHERE user_id LIKE 'pgrev-%'`,
        );
      }
    } finally {
      await handle.close();
    }
  });
  afterAll(async () => {
    for (const close of closers) await close();
  });

  criteria("pgrev", open);
});
