import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
const NOW = new Date("2026-03-16T01:00:00.000Z");
const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const T2 = "2026-03-15T00:00:00.000Z";

interface Persisted {
  store: SampleBudgetStore;
  balances: BalanceSnapshotStore;
}
/** Returns stores that share nothing with the earlier ones but what was persisted. */
type Reopen = () => Promise<Persisted>;

async function openCycle(store: SampleBudgetStore, userId: string) {
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `${userId}-id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const { cycle } = (await store.find(userId))!;
  await store.approveDraft(userId, cycle.id, "contract-1", NOW);
  await store.openIfFunded(userId, cycle.id, [], NOW);
  const record = (await store.find(userId))!;
  return record.accounts.find((a) => a.kind === "spending")!;
}

/** One run of the budget service over the given stores; `close` is the shutdown. */
async function service(userId: string, { store, balances }: Persisted) {
  const published: EventEnvelope[] = [];
  const app = createApp(config, {
    store,
    balances,
    now: () => NOW,
    publish: (e) => void published.push(e),
  });
  await app.ready();
  const headers = { "x-user-id": userId };
  return {
    published,
    close: () => app.close(),
    onReceiptParsed: (e: EventEnvelope) => app.onReceiptParsed(e),
    of: (type: string) => published.filter((e) => e.type === type),
    snapshot: (bankAccountId: string, balanceVnd: number, takenAt: string) =>
      app.inject({
        method: "POST",
        url: "/budget/balance-snapshots",
        headers,
        payload: { bankAccountId, balanceVnd, takenAt },
      }),
    gaps: async () => {
      const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
      const body = BudgetOverviewResponseSchema.parse(res.json());
      if (!body.ok) throw new Error("expected ok");
      return body.data.anomalies.filter((a) => a.kind === "missing_receipt");
    },
    answer: (id: string) =>
      app.inject({
        method: "POST",
        url: `/budget/anomalies/${id}/balance-gap`,
        headers,
        payload: { target: "bank_fee" },
      }),
  };
}
type Service = Awaited<ReturnType<typeof service>>;

const outflow = (userId: string, hint: string, amountVnd: number) =>
  ({
    id: `ev-${userId}-late`,
    type: "receipt.parsed",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: {
      receiptId: `r-${userId}-late`,
      bankTransactionRef: `FT-${userId}-late`,
      bankAccountHint: hint,
      direction: "out",
      amountVnd,
      currency: "VND",
      counterparty: null,
      memo: "AN",
      occurredAt: "2026-03-05T00:00:00.000Z",
      source: "email",
      fxProvisional: false,
    },
  }) as unknown as EventEnvelope;

interface Ctx {
  userId: string;
  accountId: string;
  hint: string;
}

/** What happens before the restart, and what the restarted service must show. */
const CASES: {
  name: string;
  key: string;
  before: (s: Service, ctx: Ctx) => Promise<unknown>;
  after: (s: Service, ctx: Ctx) => Promise<void>;
}[] = [
  {
    name: "lists an unresolved gap with the same id and figures",
    key: "open",
    before: async () => undefined,
    after: async (s, { accountId }) => {
      expect(await s.gaps()).toMatchObject([
        {
          id: `balance-discrepancy-${accountId}-${T1}`,
          subjectRef: `account:${accountId}`,
          missingReceipt: { bankAccountId: accountId, gapVnd: 75_000, takenAt: T1 },
        },
      ]);
    },
  },
  {
    name: "lets the user answer a gap found before the restart",
    key: "answer-after",
    before: async () => undefined,
    after: async (s) => {
      const [gap] = await s.gaps();
      expect((await s.answer(gap!.id)).statusCode).toBe(200);
      expect(await s.gaps()).toEqual([]);
      expect(s.of("anomaly.resolved")).toHaveLength(1);
    },
  },
  {
    name: "keeps an answered gap resolved",
    key: "answered",
    before: async (s) => {
      const [gap] = await s.gaps();
      expect((await s.answer(gap!.id)).statusCode).toBe(200);
    },
    after: async (s, { accountId }) => {
      expect(await s.gaps()).toEqual([]);
      expect((await s.answer(`balance-discrepancy-${accountId}-${T1}`)).statusCode).toBe(404);
      // The booking explains the balance: the next check starts from it and finds nothing.
      await s.snapshot(accountId, 925_000, T2);
      expect(await s.gaps()).toEqual([]);
      expect(s.of("balance.discrepancy_found")).toEqual([]);
    },
  },
  {
    name: "keeps a gap that a late receipt explained resolved",
    key: "late-before",
    before: async (s, { userId, hint }) => {
      await s.onReceiptParsed(outflow(userId, hint, 75_000));
      expect(await s.gaps()).toEqual([]);
    },
    after: async (s) => {
      expect(await s.gaps()).toEqual([]);
    },
  },
  {
    name: "resolves a kept gap when the late receipt arrives after the restart",
    key: "late-after",
    before: async () => undefined,
    after: async (s, { userId, hint }) => {
      await s.onReceiptParsed(outflow(userId, hint, 75_000));
      expect(await s.gaps()).toEqual([]);
      expect(s.of("anomaly.resolved")).toMatchObject([
        { payload: { resolution: "ledger_explains_balance" } },
      ]);
      expect(s.of("balance.discrepancy_found")).toEqual([]);
    },
  },
  {
    name: "reports a changed gap as a revision, with the new amount",
    key: "revised",
    before: async () => undefined,
    after: async (s, { userId, hint, accountId }) => {
      await s.onReceiptParsed(outflow(userId, hint, 25_000));
      expect(await s.gaps()).toMatchObject([{ missingReceipt: { gapVnd: 50_000 } }]);
      expect(s.of("balance.discrepancy_found")).toMatchObject([
        { id: `balance-discrepancy-${accountId}-${T1}-rev-1` },
      ]);
    },
  },
  {
    name: "ignores the same balance sent again and does not report the gap twice",
    key: "repeat",
    before: async () => undefined,
    after: async (s, { accountId }) => {
      await s.snapshot(accountId, 925_000, T1);
      expect(await s.gaps()).toHaveLength(1);
      expect(s.published).toEqual([]);
    },
  },
  {
    name: "compares the next balance with the one stored before the restart",
    key: "next",
    before: async () => undefined,
    after: async (s, { accountId }) => {
      await s.snapshot(accountId, 900_000, T2);
      expect((await s.gaps()).map((g) => g.missingReceipt!.gapVnd)).toEqual([75_000, 25_000]);
    },
  },
];

function restartCriteria(prefix: string, reopen: Reopen) {
  it.each(CASES)("$name", async ({ key, before, after }) => {
    const userId = `${prefix}-${key}`;
    const first = await reopen();
    const account = await openCycle(first.store, userId);
    const ctx = { userId, accountId: account.id, hint: account.code };
    const old = await service(userId, first);
    await old.snapshot(account.id, 1_000_000, T0);
    await old.snapshot(account.id, 925_000, T1);
    expect(await old.gaps()).toHaveLength(1);
    await before(old, ctx);
    await old.close();

    const restarted = await service(userId, await reopen());
    await after(restarted, ctx);
    await restarted.close();
  });

  it("keeps a booked gap resolved when the process stopped before the gap was removed", async () => {
    const userId = `${prefix}-crash`;
    const first = await reopen();
    const account = await openCycle(first.store, userId);
    const balances: BalanceSnapshotStore = Object.create(first.balances) as BalanceSnapshotStore;
    balances.save = async (user, period) => {
      if (period.gapVnd === null) throw new Error("stopped");
      await first.balances.save(user, period);
    };
    const old = await service(userId, { store: first.store, balances });
    await old.snapshot(account.id, 1_000_000, T0);
    await old.snapshot(account.id, 925_000, T1);
    const [gap] = await old.gaps();
    expect((await old.answer(gap!.id)).statusCode).toBe(500);
    await old.close();

    const restarted = await service(userId, await reopen());
    expect(await restarted.gaps()).toEqual([]);
    expect((await restarted.answer(gap!.id)).statusCode).toBe(404);
    await restarted.close();
  });

  it("does not bring a gap back when it is answered while a receipt is rechecked", async () => {
    const userId = `${prefix}-race`;
    const first = await reopen();
    const account = await openCycle(first.store, userId);
    const s = await service(userId, first);
    await s.snapshot(account.id, 1_000_000, T0);
    await s.snapshot(account.id, 925_000, T1);
    const [gap] = await s.gaps();
    const unrelated = outflow(userId, account.code, 1_000);
    (unrelated.payload as { occurredAt: string }).occurredAt = T2;
    await Promise.all([s.onReceiptParsed(unrelated), s.answer(gap!.id)]);
    expect(await s.gaps()).toEqual([]);
    await s.close();
  });
}

describe("balance gaps across a restart", () => {
  const persisted = {
    store: new MemorySampleBudgetStore(),
    balances: new MemoryBalanceSnapshotStore(),
  };
  restartCriteria("mem", async () => persisted);
});

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("balance gaps across a restart (PostgreSQL)", () => {
  const closers: (() => Promise<void>)[] = [];
  const reopen: Reopen = async () => {
    const opened = await openBudgetStore(url!);
    closers.push(opened.close);
    return { store: opened.store, balances: opened.balances };
  };
  const asAdmin = async <T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>) => {
    const handle = createDb(url!);
    try {
      return await fn(handle.db);
    } finally {
      await handle.close();
    }
  };

  beforeAll(async () => {
    await reopen();
    await asAdmin(async (db) => {
      for (const table of ["ledger", "ledger_audit", "balance_snapshot", "balance_period"]) {
        await db.execute(
          sql`DELETE FROM ${sql.raw(`budget.${table}`)} WHERE user_id LIKE 'pgbal-%'`,
        );
      }
    });
  });
  afterAll(async () => {
    for (const close of closers) await close();
  });

  restartCriteria("pgbal", reopen);

  it("keeps snapshots append-only and hides other users' rows", async () => {
    const { balances } = await reopen();
    await balances.add("pgbal-rls", {
      bankAccountId: "a1",
      balanceVnd: 5_000_000_000,
      source: "user",
      takenAt: T0,
    });
    expect(await balances.latest("pgbal-rls", "a1")).toMatchObject({
      balanceVnd: 5_000_000_000,
      takenAt: T0,
    });
    expect(await balances.latest("pgbal-nobody", "a1")).toBeUndefined();
    await expect(
      asAdmin((db) =>
        db.transaction(async (tx) => {
          await tx.execute(sql.raw("SET LOCAL ROLE budget_app"));
          await tx.execute(sql`UPDATE budget.balance_snapshot SET balance_vnd = 0`);
        }),
      ),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
  });
});
