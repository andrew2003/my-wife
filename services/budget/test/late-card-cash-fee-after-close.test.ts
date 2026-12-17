/**
 * A foreign card payment, cash withdrawal or bank fee read by a known template, made before the
 * cycle ended, whose mail arrives after the cycle left `running` (MW-446, spec 10 sections 5, 7
 * and 8): it counts in its week and in the surplus.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { BANK_FEES_SHORT_CODE } from "../src/bank-events";
import { buildHistory } from "../src/history";
import { createNextCycleDrafter } from "../src/next-cycle";
import {
  createOnboardingHandler,
  MemorySampleBudgetStore,
  type SampleBudgetRecord,
} from "../src/onboarding";
import { promoteNextDraft } from "../src/promote-cycle";
import { effectiveAllocation } from "../src/surplus";

/** Four weeks from Monday 2026-03-02; the last local day is Sunday 2026-03-29. */
const START = new Date("2026-03-02T03:00:00Z");
const AFTER = new Date("2026-03-30T06:00:00Z");
const LAST_WEEK = "2026-03-25T05:00:00Z";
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
  foreign_card: { memo: "GOOGLE*YouTube", currency: "USD" },
  cash_withdrawal: { memo: "ATM RUT TIEN", currency: "VND" },
  bank_fee: { memo: "PHI DICH VU", currency: "VND" },
} as const;
type Kind = keyof typeof KINDS;
const ASKED = ["foreign_card", "cash_withdrawal"] as const;

const mail = (kind: Kind, amountVnd: number, occurredAt = LAST_WEEK, ref: string = kind) =>
  event("receipt.parsed", `ev-${ref}`, {
    receiptId: `r-${ref}`,
    bankTransactionRef: ref,
    bankAccountHint: "MAIN",
    direction: "out",
    amountVnd,
    counterparty: null,
    occurredAt,
    source: "email",
    fxProvisional: false,
    ...KINDS[kind],
  });

const category = (r: Pick<SampleBudgetRecord, "categories">, code: string) =>
  r.categories.find((c) => c.shortCode === code);
const food = (r: Pick<SampleBudgetRecord, "categories">) => category(r, "AN")!;

async function setup(settings: Settings = {}) {
  let n = 0;
  const newId = () => `id-${++n}`;
  const published: EventEnvelope[] = [];
  const fail = { type: "" };
  const clock = { at: START };
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => START,
    newId,
    publish: () => undefined,
  })(event("onboarding.step_completed", "e0", { step: "qa_templates", skipped: true }));
  const app = await createApp(config, {
    store,
    now: () => clock.at,
    publish: async (e: EventEnvelope) => {
      if (e.type === fail.type) throw new Error("bus down");
      published.push(e);
    },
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
  Object.assign(food(r), { cycleLimitVnd: 4_000_000, priority: "want", wantOrder: 0 });
  return { store, newId, published, fail, clock, app, r };
}

type Setup = Awaited<ReturnType<typeof setup>>;
type State = "closed" | "closing" | "replaced";

async function close(s: Setup) {
  s.clock.at = AFTER;
  await s.app.runDueCycleCloses(AFTER);
}

/** Moves the cycle out of `running` and returns its id. */
async function end(s: Setup, state: State) {
  const cycleId = s.r.cycle.id;
  if (state === "replaced") {
    await createNextCycleDrafter({
      store: s.store,
      now: () => new Date("2026-03-24T03:00:00Z"),
      newId: s.newId,
      publish: () => undefined,
    })({ userId: "u1" });
  }
  if (state === "closing") s.fail.type = "cycle.closing";
  await close(s);
  s.fail.type = "";
  if (state === "replaced") {
    expect(promoteNextDraft(s.r, s.r.nextDraft!.cycle.id, "c2", AFTER)).toBe(true);
    s.r.cycle.state = "running";
    s.r.cycle.openedAt = AFTER.toISOString();
  }
  return cycleId;
}

const categoriesOf = (s: Setup, cycleId: string) =>
  cycleId === s.r.cycle.id
    ? s.r.categories
    : s.r.pastCycles!.find((p) => p.cycle.id === cycleId)!.categories;

async function answer(s: Setup, cycleId: string) {
  const res = await s.app.inject({
    method: "POST",
    url: `/budget/anomalies/${s.r.anomalies.at(-1)!.id}/category`,
    headers: { "x-user-id": "u1" },
    payload: { categoryId: food({ categories: categoriesOf(s, cycleId) }).id },
  });
  expect(res.statusCode).toBe(200);
}

async function deadline(s: Setup) {
  const at = new Date(Date.parse(s.r.anomalies.at(-1)!.expiresAt) + 1);
  s.clock.at = at;
  await s.app.runUnknownDeadlines(at);
}

const ofType = (s: Setup, type: string) => s.published.filter((e) => e.type === type);
const actions = (s: Setup, action: string) => s.r.audit.filter((a) => a.action === action);

async function untouchedSurplusVnd() {
  const s = await setup();
  await close(s);
  return s.r.cycleCloses[0]!.allocation.totalVnd;
}

/** The surplus as it stands, closing the cycle first when it is still open. */
async function surplusAfterwards(s: Setup, state: State) {
  if (state === "closing") await close(s);
  return effectiveAllocation(s.r.cycleCloses[0]!).totalVnd;
}

describe("a late foreign card payment or cash withdrawal of the last week", () => {
  const amounts = [
    { name: "within the week limit", amountVnd: 300_000, excessVnd: 0 },
    { name: "over the week limit", amountVnd: 1_200_000, excessVnd: 200_000 },
  ];
  const cases = ASKED.flatMap((kind) =>
    (["closed", "closing", "replaced"] as const).flatMap((state) =>
      (["answer", "deadline"] as const).flatMap((by) =>
        amounts.map((a) => ({ ...a, kind, state, by })),
      ),
    ),
  );

  it.each(cases)("$kind, $state cycle, booked by $by, $name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    const cycleId = await end(s, c.state);

    await s.app.onReceiptParsed(mail(c.kind, c.amountVnd));
    await s.app.onReceiptParsed(mail(c.kind, c.amountVnd));

    // Asked once, in its own cycle; nothing booked yet and no leg or held receipt is left.
    expect(s.r.anomalies).toMatchObject([{ state: "open", cycleId }]);
    expect(ofType(s, "ask.budget_category")).toHaveLength(1);
    expect(s.r.transactions).toEqual([]);
    expect(s.r.pendingLegs).toEqual([]);

    if (c.by === "answer") await answer(s, cycleId);
    else await deadline(s);
    await s.app.onReceiptParsed(mail(c.kind, c.amountVnd));

    const categoryId = food({ categories: categoriesOf(s, cycleId) }).id;
    expect(s.r.transactions).toMatchObject([
      { cycleId, amountVnd: c.amountVnd, categoryId, transactionType: c.kind },
    ]);
    expect(s.r.transactions).toHaveLength(1);
    if (c.kind === "foreign_card") expect(s.r.transactions[0]!.currency).toBe("USD");
    expect(ofType(s, "txn.recorded")).toHaveLength(1);
    expect(ofType(s, "overspend.detected").map((e) => e.payload)).toEqual(
      c.excessVnd ? [expect.objectContaining({ weekIndex: 4, excessVnd: c.excessVnd })] : [],
    );
    expect(await surplusAfterwards(s, c.state)).toBe(base - c.amountVnd);
    expect(actions(s, "surplus_corrected")).toHaveLength(c.state === "closing" ? 0 : 1);
    expect(s.r.anomalies).toHaveLength(1);
  });
});

describe("how long the late question stays open", () => {
  const cases: { kind: (typeof ASKED)[number]; settings: Settings; hours: number }[] = [
    { kind: "cash_withdrawal", settings: {}, hours: 24 },
    {
      kind: "cash_withdrawal",
      settings: { "budget.cash_allocation_deadline_hours": 5 },
      hours: 5,
    },
    { kind: "foreign_card", settings: { "budget.unknown_deadline_hours": 7 }, hours: 7 },
  ];
  it.each(cases)("$kind waits $hours hours from the question", async (c) => {
    const s = await setup(c.settings);
    await end(s, "closed");
    await s.app.onReceiptParsed(mail(c.kind, 100_000));
    expect(Date.parse(s.r.anomalies[0]!.expiresAt)).toBe(AFTER.getTime() + c.hours * HOUR_MS);
  });
});

describe("a late bank fee of the last week", () => {
  const cases = (["closed", "closing", "replaced"] as const).flatMap((state) => [
    // The system category is a fund outside the surplus, as for a fee read on time.
    { state, name: "the system category", own: false, reducedVnd: 0 },
    { state, name: "the user's category in the surplus", own: true, reducedVnd: 200_000 },
  ]);

  it.each(cases)("$state cycle, $name", async (c) => {
    const s = await setup();
    if (c.own) {
      Object.assign(category(s.r, "XE") ?? s.r.categories.find((x) => x !== food(s.r))!, {
        shortCode: BANK_FEES_SHORT_CODE,
        kind: "variable",
        countsTowardSurplus: true,
        cycleLimitVnd: 1_000_000,
      });
    }
    const twin = await setup();
    if (c.own) {
      const own = category(s.r, BANK_FEES_SHORT_CODE)!;
      Object.assign(
        twin.r.categories.find((x) => x.name === own.name)!,
        {
          shortCode: BANK_FEES_SHORT_CODE,
          kind: "variable",
          countsTowardSurplus: true,
          cycleLimitVnd: 1_000_000,
        },
      );
    }
    await close(twin);
    const base = twin.r.cycleCloses[0]!.allocation.totalVnd;
    const cycleId = await end(s, c.state);

    await s.app.onReceiptParsed(mail("bank_fee", 200_000));
    await s.app.onReceiptParsed(mail("bank_fee", 200_000));

    const fees = category({ categories: categoriesOf(s, cycleId) }, BANK_FEES_SHORT_CODE)!;
    expect(s.r.transactions).toMatchObject([
      { cycleId, amountVnd: 200_000, categoryId: fees.id, transactionType: "bank_fee" },
    ]);
    expect(s.r.transactions).toHaveLength(1);
    expect(s.r.anomalies).toEqual([]);
    expect(s.r.pendingLegs).toEqual([]);
    expect(ofType(s, "txn.recorded")).toHaveLength(1);
    expect(ofType(s, "overspend.detected")).toEqual([]);
    expect(await surplusAfterwards(s, c.state)).toBe(base - c.reducedVnd);
    if (c.state !== "replaced") {
      expect(buildHistory(s.r, 1_000).weeks[0]).toMatchObject({
        weekIndex: 4,
        // Weekly history leaves out `fund` rows, on time as well.
        spentVnd: c.own ? 200_000 : 0,
      });
    }
  });

  it("gets a category id of its own when the ended cycle had none", async () => {
    const s = await setup();
    const cycleId = await end(s, "replaced");
    await s.app.onReceiptParsed(mail("bank_fee", 10_000, "2026-04-01T05:00:00Z", "now"));
    await s.app.onReceiptParsed(mail("bank_fee", 20_000, LAST_WEEK, "late"));
    const old = category({ categories: categoriesOf(s, cycleId) }, BANK_FEES_SHORT_CODE)!;
    expect(old.id).not.toBe(category(s.r, BANK_FEES_SHORT_CODE)!.id);
    expect(actions(s, "category_created")).toHaveLength(2);
  });

  it("sends what a failed publish still owes, once", async () => {
    const s = await setup();
    await end(s, "closed");
    s.fail.type = "txn.recorded";
    await expect(s.app.onReceiptParsed(mail("bank_fee", 10_000))).rejects.toThrow("bus down");
    s.fail.type = "";
    await s.app.onReceiptParsed(mail("bank_fee", 10_000));
    expect(s.r.transactions).toHaveLength(1);
    expect(ofType(s, "txn.recorded")).toHaveLength(1);
  });
});

describe("edges", () => {
  it.each(ASKED)("asks again for a %s question whose publish failed", async (kind) => {
    const s = await setup();
    await end(s, "closed");
    s.fail.type = "ask.budget_category";
    await expect(s.app.onReceiptParsed(mail(kind, 10_000))).rejects.toThrow("bus down");
    s.fail.type = "";
    await s.app.onReceiptParsed(mail(kind, 10_000));
    expect(s.r.anomalies).toHaveLength(1);
    expect(ofType(s, "ask.budget_category")).toHaveLength(1);
  });

  it.each(Object.keys(KINDS) as Kind[])(
    "a %s after the last local day is only kept",
    async (kind) => {
      const s = await setup();
      await end(s, "closed");
      await s.app.onReceiptParsed(mail(kind, 10_000, "2026-03-29T17:30:00Z"));
      expect(s.r.transactions).toEqual([]);
      expect(s.r.anomalies).toEqual([]);
      expect(s.r.heldReceipts).toHaveLength(1);
    },
  );

  it.each(Object.keys(KINDS) as Kind[])(
    "a %s whose cycle leaves running during the delivery still counts",
    async (kind) => {
      const s = await setup();
      const record = s.store.recordTransaction.bind(s.store);
      s.store.recordTransaction = async (...args) => {
        s.r.cycle.state = "closing";
        return record(...args);
      };
      await s.app.onReceiptParsed(mail(kind, 10_000));
      if (kind === "bank_fee") expect(s.r.transactions).toHaveLength(1);
      else expect(s.r.anomalies).toMatchObject([{ state: "open" }]);
    },
  );
});

describe("the balance check around a late card payment or cash withdrawal", () => {
  const cases = ASKED.flatMap((kind) =>
    (["closed", "closing", "replaced"] as const).flatMap((state) =>
      (["open", "answer", "deadline"] as const).map((by) => ({ kind, state, by })),
    ),
  );

  it.each(cases)("$kind, $state cycle, question $by: counts it once", async (c) => {
    const s = await setup();
    const account = s.r.accounts.find((a) => a.code === "MAIN")!;
    const snapshot = async (balanceVnd: number, takenAt: string) => {
      const res = await s.app.inject({
        method: "POST",
        url: "/budget/balance-snapshots",
        headers: { "x-user-id": "u1" },
        payload: { bankAccountId: account.id, balanceVnd, takenAt },
      });
      expect(res.statusCode).toBeLessThan(300);
    };
    await snapshot(5_000_000, "2026-03-24T03:00:00.000Z");
    const cycleId = await end(s, c.state);
    await s.app.onReceiptParsed(mail(c.kind, 300_000));
    if (c.by === "answer") await answer(s, cycleId);
    if (c.by === "deadline") await deadline(s);

    await snapshot(4_700_000, "2026-04-05T03:00:00.000Z");

    expect(ofType(s, "balance.discrepancy_found")).toEqual([]);
  });
});
