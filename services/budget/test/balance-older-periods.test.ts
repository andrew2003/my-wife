/**
 * A late receipt re-checks older balance periods too, so a gap it explains is resolved and can
 * not be booked a second time (MW-671, #1554).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { MemoryBalanceSnapshotStore, type BalanceSnapshotStore } from "../src/balance-check";
import { openBudgetStore } from "../src/drizzle-ledger";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetStore,
} from "../src/onboarding";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-23T01:00:00.000Z");
/** The cycle opens before the first balance, so purchases of both weeks belong to it. */
const OPENED = new Date("2026-03-01T00:00:00.000Z");
const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const T2 = "2026-03-15T00:00:00.000Z";
const T3 = "2026-03-22T00:00:00.000Z";
const WEEK1 = "2026-03-05T00:00:00.000Z";
const WEEK2 = "2026-03-10T00:00:00.000Z";
const START = 1_000_000;

interface Persisted {
  store: SampleBudgetStore;
  balances: BalanceSnapshotStore;
}

interface Account {
  id: string;
  code: string;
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

async function service(userId: string, persisted: Persisted) {
  const { spending, other } = await openCycle(persisted.store, userId);
  const published: EventEnvelope[] = [];
  const rejected = new Set<string>();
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
    isReceiptRejected: async (_user, receiptId) => rejected.has(receiptId),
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
  return {
    userId,
    spending: spending as Account,
    other: other as Account,
    published,
    rejected,
    close: () => app.close(),
    snapshot: (account: Account, balanceVnd: number, takenAt: string) =>
      app.inject({
        method: "POST",
        url: "/budget/balance-snapshots",
        headers,
        payload: { bankAccountId: account.id, balanceVnd, takenAt },
      }),
    receipt: (ref: string, amountVnd: number, occurredAt: string, account: Account = spending) =>
      app.onReceiptParsed(
        envelope("receipt.parsed", ref, {
          receiptId: ref,
          bankTransactionRef: `FT-${userId}-${ref}`,
          bankAccountHint: account.code,
          direction: "out",
          amountVnd,
          currency: "VND",
          counterparty: null,
          memo: "AN",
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
    /** `expectedGapVnd` is the amount the answering screen showed; an old client sends none. */
    answer: (id: string, expectedGapVnd?: number) =>
      app.inject({
        method: "POST",
        url: `/budget/anomalies/${id}/balance-gap`,
        headers,
        payload: { target: "bank_fee", expectedGapVnd },
      }),
    /** Money booked for gap answers, in VND. */
    answeredVnd: async () =>
      (await persisted.store.find(userId))!.transactions
        .filter((t) => t.bankTransactionRef.startsWith("balance-gap:"))
        .reduce((sum, t) => sum + t.amountVnd, 0),
  };
}
type Service = Awaited<ReturnType<typeof service>>;

const idOf = (account: Account, takenAt: string) => `balance-discrepancy-${account.id}-${takenAt}`;

/** Balances of one account: a gap of `week1` in period one and `week2` in period two. */
async function twoWeeks(s: Service, account: Account, week1: number, week2 = 0) {
  await s.snapshot(account, START, T0);
  await s.snapshot(account, START - week1, T1);
  await s.snapshot(account, START - week1 - week2, T2);
}

interface Case {
  name: string;
  run: (s: Service) => Promise<unknown>;
  /** The gaps left, oldest first: account, balance time, amount. */
  left: (s: Service) => [Account, string, number][];
}

const CASES: Case[] = [
  {
    name: "resolves the older gap a late receipt explains",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000);
      await s.receipt("late", 75_000, WEEK1);
    },
    left: () => [],
  },
  {
    name: "keeps the unexplained part of a partly covered older gap",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000);
      await s.receipt("late", 25_000, WEEK1);
    },
    left: (s) => [[s.spending, T1, 50_000]],
  },
  {
    name: "adds up several late receipts of one older period",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000);
      await s.receipt("late-1", 25_000, WEEK1);
      await s.receipt("late-2", 50_000, WEEK1);
    },
    left: () => [],
  },
  {
    name: "drops the gap when the late receipt is larger than it",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000);
      await s.receipt("late", 100_000, WEEK1);
    },
    left: () => [],
  },
  {
    name: "resolves only the period the late receipt belongs to",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000, 30_000);
      await s.snapshot(s.spending, START - 105_000, T3);
      await s.receipt("late", 75_000, WEEK1);
    },
    left: (s) => [[s.spending, T2, 30_000]],
  },
  {
    name: "resolves several older gaps as their receipts arrive",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000, 30_000);
      await s.snapshot(s.spending, START - 105_000, T3);
      await s.receipt("late-2", 30_000, WEEK2);
      await s.receipt("late-1", 75_000, WEEK1);
    },
    left: () => [],
  },
  {
    name: "resolves the older gap of the receipt's account only",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000);
      await twoWeeks(s, s.other, 75_000);
      await s.receipt("late", 75_000, WEEK1, s.other);
    },
    left: (s) => [[s.spending, T1, 75_000]],
  },
  {
    name: "resolves the older gap when the late receipt needs a category question",
    run: async (s) => {
      await twoWeeks(s, s.spending, 75_000);
      await s.unknownReceipt("asked");
    },
    left: () => [],
  },
];

/** A listed gap of 75,000: 150,000 is missing and an unconfirmed read of 75,000 covers half. */
async function listedHalfGap(s: Service) {
  await s.snapshot(s.spending, START, T0);
  await s.unknownReceipt("asked");
  await s.snapshot(s.spending, START - 150_000, T1);
  expect(await s.gaps()).toMatchObject([{ gapVnd: 75_000 }]);
}

interface GrownCase {
  name: string;
  /** What happens after the user saw 75,000 listed and before the answer arrives. */
  change: (s: Service) => Promise<unknown>;
  /** The amount the answer says was listed; absent for a client that sends none. */
  expected: number | undefined;
  status: number;
  bookedVnd: number;
  /** The gap the list shows afterwards; null when none is left. */
  listedVnd: number | null;
}

const rejectRead = async (s: Service) => void s.rejected.add("asked");
/** The rejection, then a receipt of another period: the recheck stores the grown gap. */
const rejectAndRecheck = async (s: Service) => {
  await rejectRead(s);
  await s.receipt("unrelated", 1_000, T2);
};
const rejectAndPay = (amountVnd: number) => async (s: Service) => {
  await rejectRead(s);
  await s.receipt("part", amountVnd, WEEK1);
};
const refused = { status: 409, bookedVnd: 0 };

const GROWN: GrownCase[] = [
  {
    name: "a rejected read that triggered no recheck",
    change: rejectRead,
    expected: 75_000,
    ...refused,
    listedVnd: 150_000,
  },
  {
    name: "the same from a client that sends no amount",
    change: rejectRead,
    expected: undefined,
    ...refused,
    listedVnd: 150_000,
  },
  {
    name: "a gap a later recheck already stored",
    change: rejectAndRecheck,
    expected: 75_000,
    ...refused,
    listedVnd: 150_000,
  },
  {
    name: "growth by a single dong",
    change: rejectAndPay(74_999),
    expected: 75_000,
    ...refused,
    listedVnd: 75_001,
  },
  {
    name: "growth that a late receipt takes back",
    change: rejectAndPay(75_000),
    expected: 75_000,
    status: 200,
    bookedVnd: 75_000,
    listedVnd: null,
  },
  {
    name: "a gap that shrank, booking only what is left",
    change: (s) => s.receipt("part", 25_000, WEEK1),
    expected: 75_000,
    status: 200,
    bookedVnd: 50_000,
    listedVnd: null,
  },
];

function criteria(prefix: string, open: () => Promise<Persisted>) {
  it.each(CASES.map((c, i) => ({ ...c, key: `${prefix}-${i}` })))(
    "$name",
    async ({ key, run, left }) => {
      const s = await service(key, await open());
      await run(s);
      const gaps = await s.gaps();
      const expected = left(s);
      expect(gaps.map((g) => [g.id, g.gapVnd])).toEqual(
        expected.map(([account, takenAt, vnd]) => [idOf(account, takenAt), vnd]),
      );
      // Every gap that is gone refuses an answer; every one left books only what is still open.
      for (const account of [s.spending, s.other]) {
        for (const takenAt of [T1, T2]) {
          const id = idOf(account, takenAt);
          const open = gaps.find((g) => g.id === id);
          expect((await s.answer(id)).statusCode).toBe(open ? 200 : 404);
        }
      }
      expect(await s.answeredVnd()).toBe(expected.reduce((sum, [, , vnd]) => sum + vnd, 0));
      await s.close();
    },
  );

  it.each(GROWN.map((c, i) => ({ ...c, key: `${prefix}-grown-${i}` })))(
    "answering after $name",
    async ({ key, change, expected, status, bookedVnd, listedVnd }) => {
      const s = await service(key, await open());
      await listedHalfGap(s);
      await change(s);
      const res = await s.answer(idOf(s.spending, T1), expected);
      expect(res.statusCode).toBe(status);
      if (status === 409) expect(res.json().error.code).toBe("budget.gap_changed");
      expect(await s.answeredVnd()).toBe(bookedVnd);
      expect((await s.gaps()).map((g) => g.gapVnd)).toEqual(listedVnd === null ? [] : [listedVnd]);
      await s.close();
    },
  );

  it("refuses the listed amount until the answer carries the new one", async () => {
    const s = await service(`${prefix}-relist`, await open());
    await listedHalfGap(s);
    s.rejected.add("asked");
    const id = idOf(s.spending, T1);
    expect((await s.answer(id, 75_000)).statusCode).toBe(409);
    expect((await s.answer(id, 75_000)).statusCode).toBe(409);
    expect(await s.answeredVnd()).toBe(0);
    expect((await s.answer(id, 150_000)).json()).toMatchObject({ data: { amountVnd: 150_000 } });
    expect(await s.answeredVnd()).toBe(150_000);
    await s.close();
  });

  it("announces the older gap as resolved exactly once", async () => {
    const s = await service(`${prefix}-once`, await open());
    await twoWeeks(s, s.spending, 75_000);
    await s.receipt("late", 75_000, WEEK1);
    await s.receipt("late", 75_000, WEEK1);
    expect(s.published.filter((e) => e.type === "anomaly.resolved")).toMatchObject([
      { payload: { anomalyId: idOf(s.spending, T1), resolution: "ledger_explains_balance" } },
    ]);
    await s.close();
  });

  it("books only what is still open when the recheck after a receipt failed", async () => {
    const persisted = await open();
    const balances = Object.create(persisted.balances) as BalanceSnapshotStore;
    let fail = false;
    balances.save = async (userId, period) => {
      if (fail) throw new Error("stopped");
      await persisted.balances.save(userId, period);
    };
    const s = await service(`${prefix}-failed`, { store: persisted.store, balances });
    await twoWeeks(s, s.spending, 75_000);
    fail = true;
    await expect(s.receipt("late", 25_000, WEEK1)).rejects.toThrow("stopped");
    fail = false;
    expect((await s.answer(idOf(s.spending, T1))).json()).toMatchObject({
      data: { amountVnd: 50_000 },
    });
    expect(await s.answeredVnd()).toBe(50_000);
    await s.close();
  });

  it("lets a gap that opens again with the answered amount be answered", async () => {
    const s = await service(`${prefix}-again`, await open());
    await s.snapshot(s.spending, START, T0);
    await s.unknownReceipt("asked");
    await s.snapshot(s.spending, START - 150_000, T1);
    await s.snapshot(s.spending, START - 150_000, T2);
    const id = idOf(s.spending, T1);
    expect((await s.answer(id)).statusCode).toBe(200);
    s.rejected.add("asked");
    await s.receipt("unrelated", 1_000, T3);
    expect(await s.gaps()).toMatchObject([{ id, gapVnd: 75_000 }]);
    expect((await s.answer(id)).statusCode).toBe(200);
    expect(await s.gaps()).toEqual([]);
    expect(await s.answeredVnd()).toBe(150_000);
    await s.close();
  });
}

describe("older balance gaps and late receipts", () => {
  criteria("mem", async () => ({
    store: new MemorySampleBudgetStore(),
    balances: new MemoryBalanceSnapshotStore(),
  }));
});

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("older balance gaps and late receipts (PostgreSQL)", () => {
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
          sql`DELETE FROM ${sql.raw(`budget.${table}`)} WHERE user_id LIKE 'pgold-%'`,
        );
      }
    } finally {
      await handle.close();
    }
  });
  afterAll(async () => {
    for (const close of closers) await close();
  });

  criteria("pgold", open);
});
