import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import {
  buildFundRequests,
  createContractSignedHandler,
  createCycleApprover,
} from "../src/approval";
import { buildBudgetSheet } from "../src/budget-sheet";
import { createFundingHandler } from "../src/funding";
import { buildHistory } from "../src/history";
import { createPersistentBudgetStore, type LedgerRepository } from "../src/ledger-store";
import { createNextCycleDrafter } from "../src/next-cycle";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetRecord,
  type SampleBudgetStore,
} from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";
import { createCycleCloser } from "../src/surplus";
import { createTransactionHandler, getCategoryBalances } from "../src/transactions";
import { readWishlistPool } from "../src/wishlist";

/** The first cycle runs 4 weeks from 2026-03-01; the next one is approved on 2026-03-30. */
const START = new Date("2026-03-01T10:00:00Z");
const DRAFT_AT = new Date("2026-03-23T09:00:00Z");
const APPROVE_AT = new Date("2026-03-30T09:00:00Z");

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: APPROVE_AT.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const incoming = (ref: string, memo: string, amountVnd: number) =>
  event("receipt.parsed", `ev-${ref}`, {
    receiptId: `r-${ref}`,
    bankTransactionRef: ref,
    bankAccountHint: "MAIN",
    direction: "in",
    amountVnd,
    currency: "VND",
    counterparty: null,
    memo,
    occurredAt: APPROVE_AT.toISOString(),
    source: "email",
    fxProvisional: false,
  });

/** A record whose first cycle is closed with history, and a signed draft of the next cycle. */
async function setup(store: SampleBudgetStore = new MemorySampleBudgetStore()) {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const publish = (e: EventEnvelope) => void published.push(e);
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  return { store, newId, published, publish };
}

/** Fills the first cycle with one of everything that belongs to a single cycle. */
function fillFirstCycle(record: SampleBudgetRecord) {
  const { cycle } = record;
  cycle.state = "running";
  cycle.firstDay = "2026-03-01";
  cycle.weeks = 4;
  cycle.openedAt = START.toISOString();
  for (const a of record.accounts) a.emailNotificationsConfirmed = true;
  const food = record.categories.find((c) => c.kind === "variable" && c.priority !== "fund")!;
  record.fundings = buildFundRequests({
    sequence: cycle.sequence,
    accounts: record.accounts,
    categories: record.categories,
  }).map((t, i) => ({
    bankAccountId: t.bankAccountId,
    bankTransactionRef: `old-fund-${i}`,
    receiptId: `old-r-${i}`,
    amountVnd: t.requiredVnd * 10,
    occurredAt: START.toISOString(),
    memo: t.memo,
    counterparty: null,
    fundingCode: t.memo,
    cycleId: cycle.id,
  }));
  record.plannedItems = [
    {
      id: "item-1",
      categoryId: food.id,
      number: 1,
      amountVnd: 100_000,
      transferCode: `MW-C01W1-${food.shortCode}-01`,
      status: "planned",
    },
  ];
  record.publishedPlanWeeks = [1];
  record.closedWeeks = [{ cycleId: cycle.id, weekIndex: 1 }];
  record.overspends = [
    {
      id: "os-old",
      cycleId: cycle.id,
      weekIndex: 1,
      categoryId: food.id,
      priority: food.priority,
      weeklyLimitVnd: 100_000,
      spentVnd: 150_000,
      excessVnd: 50_000,
      announced: true,
    },
  ];
  record.limitAdjustments = [{ categoryId: food.id, weekIndex: 2, deductionVnd: 50_000 }];
  const receivable = (id: string, fundingCategoryId: string | null) => ({
    id,
    kind: "receivable" as const,
    person: "An",
    amountVnd: 200_000,
    settledVnd: 0,
    dueAt: null,
    openedAt: START.toISOString(),
    state: "open" as const,
    fundingCategoryId,
    openedAnnounced: true,
  });
  record.debts = [receivable("debt-1", food.id)];
  return food;
}

async function draftAndSign(s: Awaited<ReturnType<typeof setup>>, contractId = "k2") {
  await createNextCycleDrafter({
    store: s.store,
    now: () => DRAFT_AT,
    newId: s.newId,
    publish: s.publish,
  })({ userId: "u1" });
  const next = (await s.store.find("u1"))!.nextDraft!;
  await createContractSignedHandler({ store: s.store })(
    event("contract.signed", `signed-${contractId}`, {
      contractId,
      cycleId: next.cycle.id,
      version: 1,
    }),
  );
  return next;
}

const approver = (s: Awaited<ReturnType<typeof setup>>) =>
  createCycleApprover({ store: s.store, now: () => APPROVE_AT, publish: s.publish });

/** Memory store: the first cycle is closed and the signed draft has just been approved. */
async function promoted(prepare: (record: SampleBudgetRecord) => void = () => undefined) {
  const s = await setup();
  const record = (await s.store.find("u1"))!;
  const food = fillFirstCycle(record);
  prepare(record);
  const next = await draftAndSign(s);
  record.cycle.state = "closed";
  record.cycle.closedAt = DRAFT_AT.toISOString();
  const old = structuredClone(record);
  const result = await approver(s)({ userId: "u1", cycleId: next.cycle.id, commitmentId: "k2" });
  const now = (await s.store.find("u1"))!;
  return { ...s, record: now, old, next, result, food };
}

const newFood = (s: Awaited<ReturnType<typeof promoted>>) =>
  s.record.categories.find((c) => c.shortCode === s.food.shortCode)!;

describe("approving the signed next draft after close", () => {
  it("makes it the current cycle awaiting funds and asks for the money", async () => {
    const s = await promoted();
    expect(s.result).toMatchObject({
      ok: true,
      data: { cycle: { id: s.next.cycle.id, state: "awaiting_funds", commitmentId: "k2" } },
    });
    expect(s.record.cycle).toMatchObject({ id: s.next.cycle.id, sequence: 2, openedAt: null });
    expect(s.record.categories.map((c) => c.id)).toEqual(s.next.categories.map((c) => c.id));
    expect(s.record.nextDraft).toBeUndefined();
    const requested = s.published.filter((e) => e.type === "cycle.funds_requested");
    expect(requested.map((e) => e.id)).toEqual([`funds-requested-${s.next.cycle.id}`]);
    expect(s.record.audit.filter((a) => a.action === "cycle_became_current")).toEqual([
      expect.objectContaining({
        detail: { cycleId: s.next.cycle.id, previousCycleId: s.old.cycle.id, sequence: 2 },
      }),
    ]);
  });

  it("keeps the category ids and short codes of the previous cycle", async () => {
    const s = await promoted();
    expect(s.record.previousCycle).toEqual({
      id: s.old.cycle.id,
      state: "closed",
      categories: s.old.categories.map((c) => ({ id: c.id, shortCode: c.shortCode })),
    });
  });

  it("books a late coded transfer to the previous cycle", async () => {
    const s = await promoted();
    await createTransactionHandler({
      store: s.store,
      now: () => APPROVE_AT,
      newId: s.newId,
      publish: s.publish,
    })(
      event("receipt.parsed", "ev-late", {
        receiptId: "r-late",
        bankTransactionRef: "late",
        bankAccountHint: s.record.accounts[0]!.code,
        direction: "out",
        amountVnd: 30_000,
        currency: "VND",
        counterparty: null,
        memo: s.food.shortCode,
        occurredAt: "2026-03-30T08:00:00Z",
        source: "email",
        fxProvisional: false,
      }),
    );
    const txn = (await s.store.find("u1"))!.transactions.at(-1);
    expect(txn).toMatchObject({ cycleId: s.old.cycle.id, categoryId: s.food.id });
  });

  it("publishes one funds request when a failed publish is retried", async () => {
    const s = await setup();
    const record = (await s.store.find("u1"))!;
    fillFirstCycle(record);
    const next = await draftAndSign(s);
    record.cycle.state = "closed";
    const input = { userId: "u1", cycleId: next.cycle.id, commitmentId: "k2" };
    const failing = createCycleApprover({
      store: s.store,
      now: () => APPROVE_AT,
      publish: () => {
        throw new Error("bus down");
      },
    });
    await expect(failing(input)).rejects.toThrow("bus down");
    expect((await approver(s)(input)).ok).toBe(true);
    expect(s.published.filter((e) => e.type === "cycle.funds_requested")).toHaveLength(1);
    expect((await approver(s)(input)).ok).toBe(false);
  });

  const refusals: [string, (r: SampleBudgetRecord) => void, string, string][] = [
    ["an unsigned commitment", () => undefined, "other", "budget.contract_not_signed"],
    [
      "an invalid plan",
      (r) => (r.nextDraft!.categories[0]!.cycleLimitVnd += 1),
      "k2",
      "budget.plan_invalid",
    ],
    [
      "an unconfirmed account",
      (r) => (r.accounts[0]!.emailNotificationsConfirmed = false),
      "k2",
      "budget.account_unconfirmed",
    ],
  ];
  it.each(refusals)("refuses %s and keeps the closed cycle", async (_n, spoil, contract, code) => {
    const s = await setup();
    const record = (await s.store.find("u1"))!;
    fillFirstCycle(record);
    const next = await draftAndSign(s);
    record.cycle.state = "closed";
    spoil(record);
    const before = structuredClone(record);
    const res = await approver(s)({ userId: "u1", cycleId: next.cycle.id, commitmentId: contract });
    expect(res).toMatchObject({ ok: false, error: { code } });
    expect(await s.store.find("u1")).toEqual(before);
  });

  it("records a signature of the next cycle under the same contract id", async () => {
    const s = await setup();
    const record = (await s.store.find("u1"))!;
    fillFirstCycle(record);
    record.signedContracts = [{ contractId: "k2", cycleId: record.cycle.id }];
    const next = await draftAndSign(s);
    expect((await s.store.find("u1"))!.signedContracts).toContainEqual({
      contractId: "k2",
      cycleId: next.cycle.id,
    });
  });

  it("works on the persistent store and returns the approved state", async () => {
    const rows = new Map<string, string>();
    const read = (id: string) =>
      rows.has(id) ? (JSON.parse(rows.get(id)!) as SampleBudgetRecord) : undefined;
    const repository = {
      read: async (id: string) => read(id),
      insert: async (r: SampleBudgetRecord) => {
        rows.set(r.userId, JSON.stringify(r));
        return true;
      },
      update: async (id: string, change: (r: SampleBudgetRecord | undefined) => unknown) => {
        const record = read(id);
        const result = await change(record);
        if (record) rows.set(id, JSON.stringify(record));
        return result;
      },
    } as unknown as LedgerRepository;
    const s = await setup(createPersistentBudgetStore(repository));
    const record = read("u1")!;
    fillFirstCycle(record);
    rows.set("u1", JSON.stringify(record));
    const next = await draftAndSign(s);
    const closed = read("u1")!;
    closed.cycle.state = "closed";
    rows.set("u1", JSON.stringify(closed));
    const res = await approver(s)({ userId: "u1", cycleId: next.cycle.id, commitmentId: "k2" });
    expect(res).toMatchObject({ ok: true, data: { cycle: { state: "awaiting_funds" } } });
    expect(read("u1")!.previousCycle?.id).toBe(record.cycle.id);
    expect(read("u1")!.nextDraft).toBeUndefined();
  });
});

describe("funding of an earlier cycle", () => {
  it("does not open the new cycle, however large it was", async () => {
    const s = await promoted();
    const transfers = buildFundRequests({
      sequence: 2,
      accounts: s.record.accounts,
      categories: s.record.categories,
    });
    const at = APPROVE_AT;
    expect(await s.store.openIfFunded("u1", s.next.cycle.id, transfers, at)).toBe("not_ready");
    expect((await s.store.find("u1"))!.cycle.state).toBe("awaiting_funds");
  });

  it("opens only when every account is funded for the new cycle", async () => {
    const s = await promoted();
    const handle = createFundingHandler({
      store: s.store,
      now: () => APPROVE_AT,
      publish: s.publish,
    });
    const transfers = buildFundRequests({
      sequence: 2,
      accounts: s.record.accounts,
      categories: s.record.categories,
    }).filter((t) => t.requiredVnd > 0);
    for (const [i, t] of transfers.entries()) {
      expect((await s.store.find("u1"))!.cycle.state).toBe("awaiting_funds");
      await handle(incoming(`new-${i}`, t.memo, t.requiredVnd));
    }
    expect((await s.store.find("u1"))!.cycle.state).toBe("running");
    expect(s.published.filter((e) => e.type === "cycle.opened")).toHaveLength(1);
  });

  it("is not shown as funding of the new transfer list", async () => {
    const s = await promoted();
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      { store: s.store, now: () => APPROVE_AT },
    );
    const res = await app.inject({
      method: "GET",
      url: "/budget/funding",
      headers: { "x-user-id": "u1" },
    });
    const accounts = res.json().data.accounts as { funded: boolean; requiredVnd: number }[];
    expect(accounts.filter((a) => a.requiredVnd > 0).every((a) => !a.funded)).toBe(true);
    await app.close();
  });
});

describe("the earlier cycle is not mixed with the new one", () => {
  it("starts the new cycle with no published weeks, items or announcements", async () => {
    const s = await promoted();
    expect(s.record.publishedPlanWeeks).toEqual([]);
    expect(s.record.plannedItems).toEqual([]);
    expect(s.record.openedAnnounced).toBe(false);
    expect(s.record.pastCycles).toEqual([
      {
        cycle: s.old.cycle,
        categories: s.old.categories,
        plan: s.old.plan,
        plannedItems: s.old.plannedItems,
        publishedPlanWeeks: [1],
      },
    ]);
  });

  it("keeps the history of the earlier cycle apart from the new weeks", async () => {
    const s = await promoted();
    const before = buildHistory(s.old, 500);
    expect(before.weeks).toHaveLength(1);
    expect(buildHistory(s.record, 500)).toEqual(before);

    const current = s.record;
    current.closedWeeks.push({ cycleId: current.cycle.id, weekIndex: 1 });
    const history = buildHistory(current, 500);
    // The running cycle lists its closed week, but is no cycle row until it is closed (ADR 0098).
    expect(history.cycles.map((c) => c.sequence)).toEqual([1]);
    expect(history.weeks.map((w) => w.cycleId)).toEqual([current.cycle.id, s.old.cycle.id]);
    expect(history.weeks[0]).toMatchObject({ spentVnd: 0, penaltyVnd: 0 });
  });

  const staleWeeks: [string, number | null][] = [
    ["with a week number", 4],
    ["without a week number", null],
  ];
  it.each(staleWeeks)("ignores a late week close of the earlier cycle %s", async (_n, index) => {
    const s = await promoted();
    s.record.cycle.state = "running";
    await createWeekClosedHandler({ store: s.store, now: () => APPROVE_AT, publish: s.publish })(
      event("week.closed", "wc-old", {
        weekId: "w-old",
        firstDay: "2026-03-22",
        weekIndexInCycle: index,
      }),
    );
    const record = (await s.store.find("u1"))!;
    expect(record.closedWeeks.filter((w) => w.cycleId === record.cycle.id)).toEqual([]);
    expect(await s.store.listDeferredWeekCloses()).toEqual([]);
  });

  it("keeps the earlier deductions when a week of the new cycle is recomputed", async () => {
    const s = await promoted();
    const cycleId = s.record.cycle.id;
    s.record.cycle.state = "running";
    s.record.closedWeeks.push({ cycleId, weekIndex: 1 });
    await s.store.applyWeekRecompute(
      "u1",
      cycleId,
      [
        {
          weekIndex: 1,
          outcome: { overspends: [], adjustments: [], debts: [] },
          excessBeforeVnd: 0,
          excessAfterVnd: 0,
          deductionBeforeVnd: 0,
          deductionAfterVnd: 0,
        },
      ],
      APPROVE_AT,
      { transactionId: "t", fromCategoryId: "a", toCategoryId: "b" },
    );
    expect((await s.store.find("u1"))!.limitAdjustments).toEqual(s.old.limitAdjustments);
  });

  it("moves an open receivable to the same category of the new cycle", async () => {
    const s = await promoted();
    expect(s.record.debts[0]!.fundingCategoryId).toBe(newFood(s).id);
    expect(s.record.debts[0]).toMatchObject({ amountVnd: 200_000, settledVnd: 0, state: "open" });
    expect(s.record.audit).toContainEqual(
      expect.objectContaining({
        action: "debt_category_moved",
        detail: { debtId: "debt-1", fromCategoryId: s.food.id, toCategoryId: newFood(s).id },
      }),
    );
  });

  it("names earlier categories on the sheet and lists only the new overspends", async () => {
    const s = await promoted((r) => {
      r.penaltyDebts = [{ cycleId: r.cycle.id, categoryId: r.categories[0]!.id, amountVnd: 5_000 }];
    });
    const sheet = buildBudgetSheet(s.record, APPROVE_AT, 500);
    expect(sheet.tabs.ledger!.map((r) => r.entityId)).not.toContain("os-old");
    const debtRow = sheet.tabs.surplus!.find((r) => r.entityId.startsWith("penalty:"))!;
    expect(debtRow.cells.find((c) => c.field === "category")!.value).toBe(
      s.old.categories[0]!.name,
    );
  });

  it("keeps the saved wishlist money of the earlier cycle", async () => {
    const s = await promoted((r) => {
      r.cycleCloses = [
        {
          cycleId: r.cycle.id,
          allocation: {
            cycleId: r.cycle.id,
            totalVnd: 0,
            savingsVnd: 0,
            futurePurchasesVnd: 0,
            remainderVnd: 0,
            remainderTarget: "savings",
          },
          closedAt: DRAFT_AT.toISOString(),
          surplusAnnounced: true,
          cycleAnnounced: true,
        },
      ];
    });
    const saved = readWishlistPool(s.old).savedPoolVnd;
    expect(saved).toBeGreaterThan(0);
    s.record.categories.find((c) => c.key === "future_purchases")!.cycleLimitVnd += 1_000;
    expect(readWishlistPool(s.record).savedPoolVnd).toBe(saved);
  });

  it("still publishes the close events the earlier cycle owes", async () => {
    const s = await promoted((r) => {
      r.cycleCloses = [
        {
          cycleId: r.cycle.id,
          allocation: {
            cycleId: r.cycle.id,
            totalVnd: 0,
            savingsVnd: 0,
            futurePurchasesVnd: 0,
            remainderVnd: 0,
            remainderTarget: "savings",
          },
          closedAt: DRAFT_AT.toISOString(),
          surplusAnnounced: false,
          cycleAnnounced: false,
        },
      ];
    });
    await createCycleCloser({ store: s.store, now: () => APPROVE_AT, publish: s.publish })("u1");
    expect(s.published.map((e) => e.id)).toContain(`cycle-closed-${s.old.cycle.id}`);
    expect((await s.store.find("u1"))!.cycleCloses[0]!.cycleAnnounced).toBe(true);
  });
});

describe("a late coded transfer made before the new cycle opened", () => {
  /** Closes the first cycle for real, then approves and, when asked, funds the next one. */
  async function nextCycle(state: "awaiting_funds" | "running") {
    const s = await setup();
    fillFirstCycle((await s.store.find("u1"))!);
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      store: s.store,
      now: () => APPROVE_AT,
      publish: s.publish,
    });
    await app.runDueCycleCloses(APPROVE_AT);
    const next = await draftAndSign(s);
    await approver(s)({ userId: "u1", cycleId: next.cycle.id, commitmentId: "k2" });
    const record = (await s.store.find("u1"))!;
    const old = record.pastCycles![0]!;
    const food = old.categories.find((c) => c.kind === "variable" && c.priority !== "fund")!;
    if (state === "running") {
      const transfers = buildFundRequests({
        sequence: 2,
        accounts: record.accounts,
        categories: record.categories,
      }).filter((t) => t.requiredVnd > 0);
      for (const [i, t] of transfers.entries()) {
        await app.onReceiptParsed(incoming(`new-${i}`, t.memo, t.requiredVnd));
      }
    }
    const spend = (occurredAt: string) =>
      event("receipt.parsed", "ev-late", {
        receiptId: "r-late",
        bankTransactionRef: "late",
        bankAccountHint: record.accounts[0]!.code,
        direction: "out",
        amountVnd: 30_000,
        currency: "VND",
        counterparty: null,
        memo: food.shortCode,
        occurredAt,
        source: "email",
        fxProvisional: false,
      });
    const read = async () => (await s.store.find("u1"))!;
    return { ...s, app, next, old, food, spend, read };
  }

  // The first cycle ends on 28 March; the next one opens on 30 March at 09:00 UTC.
  it.each([
    { state: "awaiting_funds", name: "in the old cycle", at: "2026-03-25T10:00:00Z" },
    { state: "awaiting_funds", name: "between the cycles", at: "2026-03-29T12:00:00Z" },
    { state: "running", name: "in the old cycle", at: "2026-03-25T10:00:00Z" },
    { state: "running", name: "between the cycles", at: "2026-03-29T12:00:00Z" },
    { state: "running", name: "just before the opening", at: "2026-03-30T08:59:59Z" },
  ] as const)("is booked to the previous cycle: $name, new one $state", async (row) => {
    const s = await nextCycle(row.state);
    expect((await s.read()).cycle).toMatchObject({ id: s.next.cycle.id, state: row.state });

    await s.app.onReceiptParsed(s.spend(row.at));
    await s.app.onReceiptParsed(s.spend(row.at));

    const record = await s.read();
    expect(record.transactions.filter((t) => t.bankTransactionRef === "late")).toMatchObject([
      {
        cycleId: s.old.cycle.id,
        categoryId: s.food.id,
        amountVnd: 30_000,
        transactionType: "coded_unplanned",
        reconciliationResult: "unplanned",
      },
    ]);
    expect(
      getCategoryBalances(record).every((c) => c.spentVnd === 0),
      "nothing is spent in the new cycle",
    ).toBe(true);
    expect(record.overspends.filter((o) => o.cycleId === s.next.cycle.id)).toEqual([]);
    // The close of the first cycle records a debt write-off of its own.
    const booked = s.published.filter(
      (e) =>
        e.type === "txn.recorded" &&
        (e as { payload: { memo: string } }).payload.memo === s.food.shortCode,
    );
    expect(booked).toHaveLength(1);
    await s.app.close();
  });
});
