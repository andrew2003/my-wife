import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { buildBudgetSheet } from "../src/budget-sheet";
import { createExceptionClaimer } from "../src/exceptions";
import { buildHistory } from "../src/history";
import { canDraftNextCycle } from "../src/next-cycle";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionReclassifier } from "../src/over-limit";
import { buildOverview } from "../src/overview";
import { createWeekClosedHandler } from "../src/overspend";
import { createTransactionHandler } from "../src/transactions";

const ROUNDING = 1_000;
const HCM = "Asia/Ho_Chi_Minh";
const NEW_YORK = "America/New_York";
const FIRST_DAY = "2026-03-02";
/** Monday of week 2, 03:00 in Vietnam: still Sunday in UTC. */
const WEEK_2_EARLY = "2026-03-08T20:00:00.000Z";

async function seeded(timeZone: string = HCM) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  const now = () => new Date("2026-03-03T10:00:00.000Z");
  await createOnboardingHandler({ store, locale: "en", now, newId, publish: () => undefined })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: now().toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.cycle.state = "running";
  record.cycle.firstDay = FIRST_DAY;
  record.cycle.weeks = 4;
  delete record.plan;
  const gt = record.categories.find((c) => c.shortCode === "GT")!;
  for (const c of record.categories) c.cycleLimitVnd = 0;
  gt.cycleLimitVnd = 400_000; // weekly 100,000
  const spend = createTransactionHandler({ store, now, newId, publish: () => undefined });
  let r = 0;
  const book = async (memo: string, amountVnd: number, at: string) => {
    r += 1;
    await spend({
      id: `ev-${r}`,
      type: "receipt.parsed",
      occurredAt: at,
      userId: "u1",
      schemaVersion: 1,
      payload: {
        receiptId: `r-${r}`,
        bankTransactionRef: `ref-${r}`,
        bankAccountHint: "MAIN",
        direction: "out",
        amountVnd,
        currency: "VND",
        counterparty: null,
        memo,
        occurredAt: at,
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  };
  const readSettings = async () => ({ "calendar.time_zone": timeZone });
  const handle = createWeekClosedHandler({ store, now, publish: () => undefined, readSettings });
  const close = (index: number, firstDay: string) =>
    handle({
      id: `wc-${index}`,
      type: "week.closed",
      occurredAt: now().toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: index },
    } as unknown as EventEnvelope);
  return { store, record, gt, book, close, newId, readSettings };
}

describe("a spend belongs to the week of its local date", () => {
  it.each<[string, string, string, number]>([
    ["Monday 03:00 in Vietnam", HCM, WEEK_2_EARLY, 2],
    ["Monday 00:00 in Vietnam", HCM, "2026-03-08T17:00:00.000Z", 2],
    ["Sunday 23:59 in Vietnam", HCM, "2026-03-08T16:59:59.999Z", 1],
    ["Sunday 23:00 in New York", NEW_YORK, "2026-03-09T03:00:00.000Z", 1],
    ["Monday 00:00 in New York", NEW_YORK, "2026-03-09T04:00:00.000Z", 2],
  ])("overview totals and rows: %s", async (_name, zone, at, week) => {
    const s = await seeded(zone);
    await s.book("GT", 30_000, at);
    // `now` in the middle of the expected week.
    const now = new Date(week === 1 ? "2026-03-04T12:00:00.000Z" : "2026-03-11T12:00:00.000Z");
    const data = buildOverview(s.record, now, ROUNDING, zone);
    expect(data.weekIndex).toBe(week);
    expect(data.weekSpentVnd).toBe(30_000);
    expect(data.categories.find((c) => c.category.id === s.gt.id)!.spentVnd).toBe(30_000);
    expect(data.transactions.map((t) => t.weekIndex)).toEqual([week]);
  });

  it("the current week starts at local midnight", async () => {
    const s = await seeded();
    await s.book("GT", 30_000, WEEK_2_EARLY);
    const data = buildOverview(s.record, new Date(WEEK_2_EARLY), ROUNDING, HCM);
    expect(data).toMatchObject({ weekIndex: 2, weekSpentVnd: 30_000 });
  });

  it("week close counts it in week 2, not in week 1", async () => {
    const s = await seeded();
    await s.book("GT", 150_000, WEEK_2_EARLY);
    await s.close(1, FIRST_DAY);
    expect(s.store.get("u1")!.overspends).toEqual([]);
    await s.close(2, "2026-03-09");
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: 2, excessVnd: 50_000 }]);
    expect(buildHistory(s.store.get("u1")!, ROUNDING, HCM).weeks).toMatchObject([
      { weekIndex: 2, spentVnd: 150_000 },
      { weekIndex: 1, spentVnd: 0 },
    ]);
  });

  it("a category correction recomputes the local week", async () => {
    const s = await seeded();
    const other = s.record.categories.find((c) => c.id !== s.gt.id && c.kind === "variable")!;
    await s.book(other.shortCode, 150_000, WEEK_2_EARLY);
    await s.close(1, FIRST_DAY);
    await s.close(2, "2026-03-09");
    const [txn] = s.store.get("u1")!.transactions;
    const reclassify = createTransactionReclassifier({
      store: s.store,
      now: () => new Date("2026-03-17T00:00:00.000Z"),
      readSettings: s.readSettings,
    });
    expect(await reclassify("u1", txn!.id, s.gt.id)).toBe("reclassified");
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: 2, excessVnd: 50_000 }]);
  });

  it("an exception claimed early on Monday is for the new week", async () => {
    const s = await seeded();
    const claim = createExceptionClaimer({
      store: s.store,
      now: () => new Date(WEEK_2_EARLY),
      newId: s.newId,
      readSettings: s.readSettings,
    });
    expect(await claim("u1", { categoryId: s.gt.id })).toMatchObject({ ok: true });
    expect(s.store.get("u1")!.exceptionClaims).toMatchObject([{ weekIndex: 2 }]);
  });

  it("the budget sheet shows the limit of the local week", async () => {
    const s = await seeded();
    s.record.limitAdjustments = [{ categoryId: s.gt.id, weekIndex: 2, deductionVnd: 10_000 }];
    const sheet = buildBudgetSheet(s.record, new Date(WEEK_2_EARLY), ROUNDING, "categories", HCM);
    const row = sheet.tabs.categories!.find((r) => r.entityId === s.gt.id)!;
    expect(row.cells.find((c) => c.field === "weeklyLimitVnd")!.value).toBe(90_000);
  });

  it.each<[string, string, boolean]>([
    ["Sunday 23:59 before the last week", "2026-03-22T16:59:59.999Z", false],
    ["Monday 00:00 of the last week", "2026-03-22T17:00:00.000Z", true],
  ])("next cycle draft: %s", async (_name, at, allowed) => {
    const s = await seeded();
    expect(canDraftNextCycle(s.record, new Date(at), HCM)).toBe(allowed);
  });

  it("a written-off receivable is booked on the last local day of the closing week", async () => {
    const s = await seeded();
    s.record.debts = [
      {
        id: "d1",
        kind: "receivable",
        person: "An",
        amountVnd: 20_000,
        settledVnd: 0,
        dueAt: "2026-01-01T00:00:00.000Z",
        state: "open",
        fundingCategoryId: s.gt.id,
        openedAt: "2025-12-01T00:00:00.000Z",
        openedAnnounced: true,
      },
    ];
    await s.close(1, FIRST_DAY);
    const [txn] = s.store.get("u1")!.transactions;
    expect(txn).toMatchObject({ amountVnd: 20_000, occurredAt: "2026-03-08T16:59:59.999Z" });
    expect(buildHistory(s.store.get("u1")!, ROUNDING, HCM).weeks).toMatchObject([
      { weekIndex: 1, spentVnd: 20_000 },
    ]);
  });
});

describe("unknown expense around the end of a closing cycle", () => {
  const LAST_WEEK = new Date("2026-03-31T10:00:00.000Z");
  const anomaly = (cycleId: string, amountVnd: number, occurredAt: string) =>
    ({
      id: `a-${occurredAt}`,
      kind: "unknown_receipt",
      state: "open",
      cycleId,
      receiptId: `r-${occurredAt}`,
      receipt: {
        amountVnd,
        occurredAt,
        memo: "m",
        direction: "out",
        bankTransactionRef: `ref-${occurredAt}`,
        bankAccountHint: "MAIN",
      },
    }) as never;

  it.each<[string, string, number]>([
    ["on the last day, local 23:59", "2026-03-29T16:59:59.999Z", 40_000],
    ["the day after the last week, local 00:00", "2026-03-29T17:00:00.000Z", 0],
    ["two days after the last week", "2026-03-31T05:00:00.000Z", 0],
  ])("%s: the week total matches the week list", async (_name, at, weekSpentVnd) => {
    const s = await seeded();
    s.record.cycle.state = "closing";
    s.record.anomalies = [anomaly(s.record.cycle.id, 40_000, at)];
    const data = buildOverview(s.record, LAST_WEEK, ROUNDING, HCM);
    expect(data.weekIndex).toBe(4);
    expect(data.weekSpentVnd).toBe(weekSpentVnd);
    expect(data.cycleSpentVnd).toBe(40_000);
  });

  it("a booked row after the last week stays in the last week, total and rows", async () => {
    const s = await seeded();
    await s.book("GT", 30_000, "2026-03-31T05:00:00.000Z");
    s.record.cycle.state = "closing";
    const data = buildOverview(s.record, LAST_WEEK, ROUNDING, HCM);
    expect(data.weekSpentVnd).toBe(30_000);
    expect(data.transactions.map((t) => t.weekIndex)).toEqual([4]);
  });
});
