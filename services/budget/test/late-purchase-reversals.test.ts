/**
 * Reversals of late purchases (MW-464, spec 10 sections 3, 5, 7 and 9): money returned for a late
 * card payment or cash withdrawal of a closing cycle is netted, and one returned for an unknown
 * purchase of a cycle awaiting funds raises no unexplained inflow.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createApp } from "../src/app";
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

const BACK_AT = "2026-03-31T05:00:00Z";
const SHOP = "Shop A";
const PURCHASE = 300_000;

const mailFrom = (kind: Kind, amountVnd: number) => ({
  ...(mail(kind, amountVnd).payload as Record<string, unknown>),
  counterparty: SHOP,
});
const lateMail = (kind: Kind, amountVnd: number) =>
  event("receipt.parsed", `ev-${kind}`, mailFrom(kind, amountVnd));
const back = (amountVnd: number, ref: string, s: Setup) =>
  s.app.onReceiptParsed(
    event("receipt.parsed", `ev-${ref}`, {
      receiptId: `r-${ref}`,
      bankTransactionRef: ref,
      bankAccountHint: "MAIN",
      direction: "in",
      amountVnd,
      currency: "VND",
      counterparty: SHOP,
      memo: "",
      occurredAt: BACK_AT,
      source: "email",
      fxProvisional: false,
    }),
  );
const refunds = (s: Setup) => s.r.transactions.filter((t) => t.transactionType === "refund");
const spentOf = (s: Setup, cycleId: string) => {
  const cats = categoriesOf(s, cycleId);
  const id = food({ categories: cats }).id;
  return s.r.transactions
    .filter((t) => t.cycleId === cycleId && t.categoryId === id)
    .reduce((n, t) => n + (t.direction === "out" ? t.amountVnd : -(t.restoredVnd ?? 0)), 0);
};

describe("a reversal of a late card payment or cash withdrawal of a closing cycle", () => {
  const amounts = [
    { name: "full", backVnd: [PURCHASE], netVnd: 0, incomeVnd: [] as number[] },
    { name: "partial", backVnd: [100_000], netVnd: 200_000, incomeVnd: [] },
    { name: "two parts", backVnd: [100_000, 200_000], netVnd: 0, incomeVnd: [] },
    { name: "excess", backVnd: [PURCHASE + 50_000], netVnd: 0, incomeVnd: [50_000] },
  ];
  const cases = ASKED.flatMap((kind) =>
    (["answer", "deadline"] as const).flatMap((by) =>
      (["before", "after"] as const).flatMap((when) =>
        amounts.map((a) => ({ ...a, kind, by, when })),
      ),
    ),
  );

  it.each(cases)("$kind, booked by $by, reversed $when the booking, $name", async (c) => {
    const base = await untouchedSurplusVnd();
    const s = await setup();
    const cycleId = await end(s, "closing");
    await s.app.onReceiptParsed(lateMail(c.kind, PURCHASE));
    const reverseAll = async () => {
      for (const [i, v] of c.backVnd.entries()) await back(v, `back-${i}`, s);
    };
    const book = async () => {
      if (c.by === "answer") await answer(s, cycleId);
      else await deadline(s);
      await s.app.onReceiptParsed(lateMail(c.kind, PURCHASE));
    };
    if (c.when === "before") {
      await reverseAll();
      await book();
    } else {
      await book();
      await reverseAll();
    }
    expect(refunds(s)).toHaveLength(c.backVnd.length);
    expect(s.r.pendingLegs).toEqual([]);
    expect(spentOf(s, cycleId)).toBe(c.netVnd);
    expect(s.r.incomePool.map((e) => e.amountVnd)).toEqual(c.incomeVnd);
    expect(await surplusAfterwards(s, "closing")).toBe(base - c.netVnd);
    const booked = s.r.transactions.find((t) => t.direction === "out")!;
    for (const r of refunds(s)) {
      expect(r.refundOfTransactionId).toBe(booked.id);
      expect(r.categoryId).toBe(booked.categoryId);
    }
  });
});
