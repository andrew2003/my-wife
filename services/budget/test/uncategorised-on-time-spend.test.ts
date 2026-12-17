/**
 * A cash withdrawal or foreign card payment read on time and never given a category is booked when
 * its allocation deadline passes, and counts in its week and in the surplus (MW-448, spec 10
 * sections 5, 7 and 8).
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { buildHistory } from "../src/history";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetRecord,
} from "../src/onboarding";
import { createCycleCloser, effectiveAllocation } from "../src/surplus";

/** Four weeks from Monday 2026-03-02; the last local day is Sunday 2026-03-29. */
const START = new Date("2026-03-02T03:00:00Z");
const AFTER = new Date("2026-03-30T06:00:00Z");
const WEEK_1 = "2026-03-04T05:00:00Z";
const LAST_DAY = "2026-03-29T10:00:00Z";
const HOUR_MS = 3_600_000;

type Settings = Partial<Record<SettingKey, unknown>>;

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

const event = (type: string, id: string, payload: unknown) =>
  ({
    id,
    type,
    occurredAt: START.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const KINDS = {
  cash_withdrawal: { memo: "ATM RUT TIEN", currency: "VND" },
  foreign_card: { memo: "GOOGLE*YouTube", currency: "USD" },
} as const;
type Kind = keyof typeof KINDS;
const BOTH = Object.keys(KINDS) as Kind[];

const mail = (kind: Kind, amountVnd: number, occurredAt: string) =>
  event("receipt.parsed", `ev-${kind}`, {
    receiptId: `r-${kind}`,
    bankTransactionRef: kind,
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd,
    counterparty: "SHOP",
    occurredAt,
    source: "email",
    fxProvisional: false,
    ...KINDS[kind],
  });

const food = (r: Pick<SampleBudgetRecord, "categories">) =>
  r.categories.find((c) => c.shortCode === "AN")!;

/** Both deadlines are set to the same number of hours unless a test says otherwise. */
const wait = (hours: number): Settings => ({
  "budget.cash_allocation_deadline_hours": hours,
  "budget.unknown_deadline_hours": hours,
});

async function setup(settings: Settings = {}, { want = true } = {}) {
  let n = 0;
  const published: EventEnvelope[] = [];
  const fail = { type: "" };
  const clock = { at: START };
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const publish = async (e: EventEnvelope) => {
    if (e.type === fail.type) throw new Error("bus down");
    published.push(e);
  };
  const app = await createApp(config, {
    store,
    now: () => clock.at,
    publish,
    readSettings: async () => settings,
  });
  const r = (await store.find("u1"))!;
  r.cycle.state = "running";
  r.cycle.firstDay = "2026-03-02";
  r.cycle.weeks = 4;
  r.cycle.openedAt = START.toISOString();
  r.plan = undefined;
  // Food is the only `want` category, so the deadline books there.
  for (const c of r.categories) {
    if (c.priority === "want") c.priority = "need";
  }
  Object.assign(food(r), {
    cycleLimitVnd: 4_000_000,
    priority: want ? "want" : "need",
    wantOrder: 0,
  });
  return { store, published, publish, fail, clock, app, r };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function read(s: Setup, kind: Kind, amountVnd: number, occurredAt: string) {
  s.clock.at = new Date(occurredAt);
  await s.app.onReceiptParsed(mail(kind, amountVnd, occurredAt));
}

async function sweep(s: Setup, at: Date) {
  s.clock.at = at;
  await s.app.runUnknownDeadlines(at);
}

async function closeWeek(s: Setup, weekIndex: number, at: Date) {
  s.clock.at = at;
  const firstDay = `2026-03-${String(2 + (weekIndex - 1) * 7).padStart(2, "0")}`;
  await s.app.onWeekClosed(
    event("week.closed", `week-${weekIndex}`, {
      weekId: `week-${weekIndex}`,
      firstDay,
      weekIndexInCycle: weekIndex,
    }),
  );
}

async function closeCycle(s: Setup, at = AFTER) {
  s.clock.at = at;
  await s.app.runDueCycleCloses(at);
}

const later = (iso: string, hours: number) => new Date(Date.parse(iso) + hours * HOUR_MS);
const ofType = (s: Setup, type: string) => s.published.filter((e) => e.type === type);
const actions = (s: Setup, action: string) => s.r.audit.filter((a) => a.action === action);
const surplusVnd = (s: Setup) => effectiveAllocation(s.r.cycleCloses[0]!).totalVnd;

async function untouchedSurplusVnd() {
  const s = await setup();
  await closeCycle(s);
  return surplusVnd(s);
}

const amounts = [
  { name: "within the week limit", amountVnd: 300_000, excessVnd: 0 },
  { name: "over the week limit", amountVnd: 1_200_000, excessVnd: 200_000 },
];
const cases = BOTH.flatMap((kind) => amounts.map((a) => ({ ...a, kind })));

const overspends = (s: Setup) => ofType(s, "overspend.detected").map((e) => e.payload);
const expectedOverspend = (weekIndex: number, excessVnd: number) =>
  excessVnd ? [expect.objectContaining({ weekIndex, excessVnd })] : [];

function expectBooked(s: Setup, kind: Kind, amountVnd: number) {
  expect(s.r.transactions).toMatchObject([
    { amountVnd, categoryId: food(s.r).id, transactionType: kind },
  ]);
  expect(actions(s, "transaction_allocated_by_deadline")).toMatchObject([
    { detail: { categoryId: food(s.r).id, amountVnd } },
  ]);
  // Announced once more, now with its category.
  expect(ofType(s, "txn.recorded").map((e) => e.payload)).toEqual([
    expect.objectContaining({ categoryId: null }),
    expect.objectContaining({ categoryId: food(s.r).id }),
  ]);
}

describe("an uncategorised purchase read on time, when its deadline passes", () => {
  it.each(cases)("$kind, week still open, $name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup(wait(24));
    await read(s, c.kind, c.amountVnd, WEEK_1);

    await sweep(s, later(WEEK_1, 23));
    expect(s.r.transactions).toMatchObject([{ categoryId: null }]);

    await sweep(s, later(WEEK_1, 25));
    await sweep(s, later(WEEK_1, 26));
    expectBooked(s, c.kind, c.amountVnd);
    expect(overspends(s)).toEqual([]);

    await closeCycle(s);
    expect(buildHistory(s.r, 1_000).weeks.at(-1)).toMatchObject({
      weekIndex: 1,
      spentVnd: c.amountVnd,
    });
    expect(overspends(s)).toEqual(expectedOverspend(1, c.excessVnd));
    expect(surplusVnd(s)).toBe(base - c.amountVnd);
  });

  it.each(cases)("$kind, week already closed, $name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup(wait(240));
    await read(s, c.kind, c.amountVnd, WEEK_1);
    await closeWeek(s, 1, new Date("2026-03-10T03:00:00Z"));
    expect(overspends(s)).toEqual([]);

    await sweep(s, later(WEEK_1, 241));
    expectBooked(s, c.kind, c.amountVnd);
    expect(overspends(s)).toEqual(expectedOverspend(1, c.excessVnd));
    expect(s.r.limitAdjustments).toEqual(
      c.excessVnd ? [expect.objectContaining({ categoryId: food(s.r).id, weekIndex: 2 })] : [],
    );

    await closeCycle(s);
    // The excess is also taken from the next week's limit, not from the surplus twice.
    expect(surplusVnd(s)).toBe(base - c.amountVnd);
  });

  it.each(cases)("$kind, cycle waits in closing for it, $name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup(wait(72));
    await read(s, c.kind, c.amountVnd, LAST_DAY);

    await closeCycle(s);
    expect(s.r.cycle.state).toBe("closing");
    expect(s.r.cycleCloses).toEqual([]);

    await sweep(s, later(LAST_DAY, 73));
    expectBooked(s, c.kind, c.amountVnd);
    await closeCycle(s, later(LAST_DAY, 74));
    expect(s.r.cycle.state).toBe("closed");
    expect(overspends(s)).toEqual(expectedOverspend(4, c.excessVnd));
    expect(surplusVnd(s)).toBe(base - c.amountVnd);
  });

  it.each(cases)("$kind, cycle already closed without it, $name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup(wait(72));
    await read(s, c.kind, c.amountVnd, LAST_DAY);
    // A split made while the purchase had no category, as before this rule.
    for (const week of [1, 2, 3, 4]) await closeWeek(s, week, AFTER);
    await s.store.startCycleClosing("u1", s.r.cycle.id, AFTER);
    await createCycleCloser({ store: s.store, now: () => AFTER, publish: s.publish })("u1");
    expect(surplusVnd(s)).toBe(base);

    await sweep(s, later(LAST_DAY, 73));
    expectBooked(s, c.kind, c.amountVnd);
    expect(overspends(s)).toEqual(expectedOverspend(4, c.excessVnd));
    expect(surplusVnd(s)).toBe(base - c.amountVnd);
    expect(s.r.cycleCloses[0]!.allocation.totalVnd).toBe(base);
    expect(actions(s, "surplus_corrected")).toHaveLength(1);
  });
});

describe("the deadline of a purchase with no category", () => {
  const waits = [
    { kind: "cash_withdrawal" as const, settings: {}, hours: 24, from: "purchase" },
    {
      kind: "cash_withdrawal" as const,
      settings: { "budget.cash_allocation_deadline_hours": 5 },
      hours: 5,
      from: "purchase",
    },
    {
      kind: "foreign_card" as const,
      settings: { "budget.unknown_deadline_hours": 7 },
      hours: 7,
      from: "reading",
    },
  ];
  it.each(waits)("$kind waits $hours hours from the $from", async (c) => {
    const s = await setup(c.settings);
    const readAt = later(WEEK_1, 100);
    s.clock.at = readAt;
    await s.app.onReceiptParsed(mail(c.kind, 100_000, WEEK_1));
    const start = c.from === "purchase" ? WEEK_1 : readAt.toISOString();
    expect(s.r.transactions[0]!.allocationDeadlineAt).toBe(later(start, c.hours).toISOString());
    await sweep(s, later(start, c.hours - 1));
    if (c.from === "reading") expect(s.r.transactions[0]!.categoryId).toBeNull();
    await sweep(s, later(start, c.hours));
    expect(s.r.transactions[0]!.categoryId).toBe(food(s.r).id);
  });

  it("applies to a card payment stored without one, from the purchase", async () => {
    const s = await setup(wait(24));
    await read(s, "foreign_card", 100_000, WEEK_1);
    delete s.r.transactions[0]!.allocationDeadlineAt;
    await sweep(s, later(WEEK_1, 23));
    expect(s.r.transactions[0]!.categoryId).toBeNull();
    await sweep(s, later(WEEK_1, 24));
    expect(s.r.transactions[0]!.categoryId).toBe(food(s.r).id);
  });

  it("leaves a card payment alone once the user gave it a category", async () => {
    const s = await setup(wait(24));
    await read(s, "foreign_card", 100_000, WEEK_1);
    const chosen = s.r.categories.find((c) => c.priority === "need")!.id;
    const res = await s.app.inject({
      method: "POST",
      url: `/budget/transactions/${s.r.transactions[0]!.id}/category`,
      headers: { "x-user-id": "u1" },
      payload: { categoryId: chosen },
    });
    expect(res.statusCode).toBe(200);
    await sweep(s, later(WEEK_1, 25));
    expect(s.r.transactions[0]!.categoryId).toBe(chosen);
    expect(actions(s, "transaction_allocated_by_deadline")).toEqual([]);
  });

  it.each(BOTH)("keeps a %s unbooked and the cycle free without a want category", async (kind) => {
    const s = await setup(wait(72), { want: false });
    await read(s, kind, 100_000, LAST_DAY);
    await sweep(s, later(LAST_DAY, 73));
    expect(s.r.transactions[0]!.categoryId).toBeNull();
    await closeCycle(s, later(LAST_DAY, 74));
    expect(s.r.cycle.state).toBe("closed");
  });

  it("moves the reversal of a card payment with it", async () => {
    const s = await setup(wait(24));
    await read(s, "foreign_card", 500_000, WEEK_1);
    s.clock.at = later(WEEK_1, 1);
    await s.app.onReceiptParsed(
      event("receipt.parsed", "ev-back", {
        receiptId: "r-back",
        bankTransactionRef: "back",
        bankAccountHint: "MAIN",
        direction: "in",
        amountVnd: 200_000,
        counterparty: "SHOP",
        occurredAt: later(WEEK_1, 1).toISOString(),
        memo: "REFUND",
        currency: "VND",
        source: "email",
        fxProvisional: false,
      }),
    );
    await sweep(s, later(WEEK_1, 25));
    expect(s.r.transactions.map((t) => t.categoryId)).toEqual([food(s.r).id, food(s.r).id]);
    await closeCycle(s);
    expect(buildHistory(s.r, 1_000).weeks.at(-1)).toMatchObject({ spentVnd: 300_000 });
  });

  it.each(["txn.recorded", "overspend.detected"])("retries %s after a failed send", async (t) => {
    const s = await setup(wait(240));
    await read(s, "cash_withdrawal", 1_200_000, WEEK_1);
    await closeWeek(s, 1, new Date("2026-03-10T03:00:00Z"));
    s.fail.type = t;
    await sweep(s, later(WEEK_1, 241));
    s.fail.type = "";
    await sweep(s, later(WEEK_1, 242));
    await sweep(s, later(WEEK_1, 243));
    expect(ofType(s, "txn.recorded")).toHaveLength(2);
    expect(ofType(s, "overspend.detected")).toHaveLength(1);
    expect(actions(s, "transaction_allocated_by_deadline")).toHaveLength(1);
  });
});
