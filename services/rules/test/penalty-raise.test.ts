import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  DEFAULT_PENALTY_SETTINGS,
  InMemoryPenaltyStore,
  createPenaltyService,
  type PenaltySettings,
} from "../src/penalty";
import { InMemoryPenaltyDebtStore, type WantLimit } from "../src/penalty-source";
import { InMemoryTrialStore } from "../src/trial";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const CAT = "55555555-5555-4555-8555-555555555555";
const T0 = new Date("2026-11-30T03:00:00.000Z");
const DAY = 24 * 3_600_000;
const later = (days: number) => new Date(T0.getTime() + days * DAY);

function overspend(excessVnd: number, priority = "want"): EventEnvelope {
  return {
    id: `overspend-${CYCLE}-1-${CAT}`,
    type: "overspend.detected",
    userId: USER,
    occurredAt: T0.toISOString(),
    schemaVersion: 1,
    payload: {
      cycleId: CYCLE,
      weekIndex: 1,
      categoryId: CAT,
      priority,
      weeklyLimitVnd: 200_000,
      spentVnd: 200_000 + excessVnd,
      excessVnd,
    },
  } as EventEnvelope;
}

function receipt(amountVnd: number, memo: string, occurredAt: Date, ref = "FT1"): EventEnvelope {
  return {
    id: `receipt-${ref}`,
    type: "receipt.parsed",
    userId: USER,
    occurredAt: occurredAt.toISOString(),
    schemaVersion: 1,
    payload: {
      receiptId: "99999999-9999-4999-8999-999999999999",
      bankTransactionRef: ref,
      bankAccountHint: "PEN",
      direction: "in",
      amountVnd,
      currency: "VND",
      counterparty: null,
      memo,
      occurredAt: occurredAt.toISOString(),
      source: "template",
      fxProvisional: false,
    },
  } as EventEnvelope;
}

function setup(opts: { trial?: boolean; wants?: WantLimit[] } = {}) {
  const events: EventEnvelope[] = [];
  const settings: PenaltySettings = { ...DEFAULT_PENALTY_SETTINGS };
  const trialStore = new InMemoryTrialStore();
  if (opts.trial) {
    trialStore.create({
      userId: USER,
      settings: { weeks: 4, installmentsK: 1 },
      startedAt: T0.toISOString(),
      endsAt: later(28).toISOString(),
      state: "active",
      startedPublished: true,
      endedPublished: false,
      settledPublished: false,
    });
  }
  const store = new InMemoryPenaltyStore();
  const debtStore = new InMemoryPenaltyDebtStore();
  let n = 0;
  const service = createPenaltyService({
    store,
    trialStore,
    debtStore,
    ...(opts.wants ? { readWantList: async () => opts.wants! } : {}),
    publish: (e) => void events.push(e),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    readSettings: async () => ({ ...settings }),
  });
  const entry = () => {
    expect(store.list(USER)).toHaveLength(1);
    return store.list(USER)[0]!;
  };
  const audits = (action: string) => store.audit(USER).filter((a) => a.action === action);
  return { service, store, trialStore, debtStore, events, settings, entry, audits };
}

describe("a larger excess for an existing overspend penalty (table)", () => {
  const cases = [
    { name: "larger excess raises", percent: 100, next: 80_000, amount: 80_000, raised: 1 },
    { name: "same excess changes nothing", percent: 100, next: 50_000, amount: 50_000, raised: 0 },
    // A smaller excess lowers an unpaid entry (penalty-lower.test.ts); it is never a raise.
    {
      name: "smaller excess is not a raise",
      percent: 100,
      next: 30_000,
      amount: 30_000,
      raised: 0,
    },
    { name: "zero excess changes nothing", percent: 100, next: 0, amount: 50_000, raised: 0 },
    { name: "percent, rounded half up", percent: 50, next: 80_001, amount: 40_001, raised: 1 },
  ];
  it.each(cases)("$name", async ({ percent, next, amount, raised }) => {
    const { service, settings, entry, audits } = setup();
    settings.overspendPercent = percent;
    await service.onOverspendDetected(overspend(50_000), T0);
    const r = await service.onOverspendDetected(overspend(next), later(1));
    expect(r).toMatchObject({ status: "due", amountVnd: amount, duplicate: true });
    expect(entry().amountVnd).toBe(amount);
    expect(audits("penalty.created")).toHaveLength(1);
    expect(audits("penalty.raised")).toHaveLength(raised);
  });

  it("audits the old and new amount, keeps the code and gives the full window again", async () => {
    const { service, entry, audits, events } = setup();
    await service.onOverspendDetected(overspend(50_000), T0);
    const before = entry();
    await service.onOverspendDetected(overspend(80_000), later(3));
    await service.onOverspendDetected(overspend(80_000), later(4));

    expect(entry()).toMatchObject({ id: before.id, transferCode: before.transferCode });
    expect(Date.parse(entry().dueDate) - Date.parse(before.dueDate)).toBe(3 * DAY);
    expect(audits("penalty.raised")).toHaveLength(1);
    const audit = audits("penalty.raised")[0]!;
    expect(audit).toMatchObject({
      penaltyId: before.id,
      at: later(3).toISOString(),
      detail: { fromVnd: 50_000, toVnd: 80_000, excessVnd: 80_000, status: "due" },
    });
    expect(entry().auditRefs).toContain(audit.id);
    expect(events.map((e) => e.type)).toEqual(["penalty.issued"]);
  });

  it("uses the percent and need mode in force when the penalty was created", async () => {
    const { service, settings, entry } = setup();
    settings.overspendPercent = 50;
    await service.onOverspendDetected(overspend(50_000, "need"), T0);
    settings.overspendPercent = 100;
    settings.needMode = "warn_only";
    await service.onOverspendDetected(overspend(80_000, "need"), later(1));
    expect(entry().amountVnd).toBe(40_000);
  });

  it("two concurrent deliveries end at the larger excess with one penalty", async () => {
    const { service, entry } = setup();
    await Promise.all([
      service.onOverspendDetected(overspend(50_000), T0),
      service.onOverspendDetected(overspend(80_000), T0),
    ]);
    expect(entry().amountVnd).toBe(80_000);
  });

  it("raises a suspended penalty and the suspended total of the trial", async () => {
    const { service, trialStore, entry, events } = setup({ trial: true });
    await service.onOverspendDetected(overspend(50_000), T0);
    const r = await service.onOverspendDetected(overspend(80_000), later(1));
    expect(r).toMatchObject({ status: "suspended", amountVnd: 80_000 });
    expect(entry()).toMatchObject({ status: "suspended", amountVnd: 80_000 });
    expect(trialStore.suspended(USER)).toEqual([
      {
        id: entry().id,
        source: "overspend",
        amountVnd: 80_000,
        installments: [],
        status: "suspended",
      },
    ]);
    expect(events.map((e) => e.type)).toEqual(["penalty.suspended"]);
  });

  it("never enlarges a paid penalty; the larger excess is audited once", async () => {
    const { service, entry, audits, events } = setup();
    await service.onOverspendDetected(overspend(50_000), T0);
    await service.onReceiptParsed(receipt(50_000, entry().transferCode, later(1)), later(1));
    const r = await service.onOverspendDetected(overspend(80_000), later(2));
    await service.onOverspendDetected(overspend(80_000), later(3));

    expect(r).toMatchObject({ amountVnd: 50_000, duplicate: true });
    expect(entry()).toMatchObject({ status: "paid", amountVnd: 50_000 });
    expect(audits("penalty.raised")).toHaveLength(0);
    expect(audits("penalty.raise_skipped")).toHaveLength(1);
    expect(audits("penalty.raise_skipped")[0]!.detail).toMatchObject({
      reason: "already_paid",
      fromVnd: 50_000,
      toVnd: 80_000,
    });
    expect(events.map((e) => e.type)).toEqual(["penalty.issued", "penalty.paid"]);
  });

  it("allocates only the increase from the want list, once", async () => {
    const wants = [{ categoryId: CAT, remainingLimitVnd: 60_000 }];
    const { service, debtStore } = setup({ wants });
    await service.onOverspendDetected(overspend(50_000), T0);
    await service.onOverspendDetected(overspend(80_000), later(1));
    await service.onOverspendDetected(overspend(80_000), later(2));
    expect(debtStore.list(USER).map((r) => r.penaltyVnd)).toEqual([50_000, 30_000]);
    expect(debtStore.balance(USER)).toBe(0);
  });
});

describe("paying a raised penalty (table)", () => {
  // Raised from 50,000 to 80,000 one day after T0.
  const cases = [
    { name: "old amount sent before the raise", vnd: 50_000, sent: 0.5, paid: 50_000 },
    { name: "new amount sent before the raise", vnd: 80_000, sent: 0.5, paid: 80_000 },
    { name: "old amount sent after the grace window", vnd: 50_000, sent: 5, paid: undefined },
    { name: "new amount sent after the raise", vnd: 80_000, sent: 2, paid: 80_000 },
    { name: "too little sent before the raise", vnd: 49_999, sent: 0.5, paid: undefined },
  ];
  it.each(cases)("$name", async ({ vnd, sent, paid }) => {
    const { service, entry, events } = setup();
    await service.onOverspendDetected(overspend(50_000), T0);
    await service.onOverspendDetected(overspend(80_000), later(1));
    await service.onReceiptParsed(receipt(vnd, entry().transferCode, later(sent)), later(3));
    expect(entry().status).toBe(paid === undefined ? "due" : "paid");
    expect(entry().amountVnd).toBe(paid ?? 80_000);
    const sentPaid = events.find((e) => e.type === "penalty.paid");
    expect((sentPaid?.payload as { amountVnd: number } | undefined)?.amountVnd).toBe(paid);
  });
});

describe("the old amount sent just after a raise (table)", () => {
  // Raised from 50,000 to 80,000 at day 1; the grace window is `penalty.payment_grace_days`.
  const cases = [
    { name: "old amount inside the window", vnd: 50_000, sent: 2, days: 3, paid: 50_000 },
    { name: "old amount at the window end", vnd: 50_000, sent: 4, days: 3, paid: undefined },
    { name: "old amount after the window", vnd: 50_000, sent: 5, days: 3, paid: undefined },
    { name: "window of zero days", vnd: 50_000, sent: 1.5, days: 0, paid: undefined },
    { name: "too little inside the window", vnd: 49_999, sent: 2, days: 3, paid: undefined },
  ];
  it.each(cases)("$name", async ({ vnd, sent, days, paid }) => {
    const { service, entry, events, settings } = setup();
    settings.paymentGraceDays = days;
    await service.onOverspendDetected(overspend(50_000), T0);
    await service.onOverspendDetected(overspend(80_000), later(1));
    const r = await service.onReceiptParsed(
      receipt(vnd, entry().transferCode, later(sent)),
      later(sent),
    );
    expect(entry().status).toBe(paid === undefined ? "due" : "paid");
    expect(entry().amountVnd).toBe(paid ?? 80_000);
    if (paid !== undefined) {
      expect(r.status).toBe("paid");
      return;
    }
    // Not silently ignored: the user is told the amount still owed.
    expect(r).toEqual({ status: "underpaid", owedVnd: 80_000 });
    const told = events.filter((e) => e.type === "penalty.issued");
    expect(told).toHaveLength(2);
    expect(told[1]!.payload).toMatchObject({
      penaltyId: entry().id,
      amountVnd: 80_000,
      transferCode: entry().transferCode,
    });
  });

  it("tells once per receipt, and a later full payment still works", async () => {
    const { service, entry, events } = setup();
    await service.onOverspendDetected(overspend(50_000), T0);
    await service.onOverspendDetected(overspend(80_000), later(1));
    const short = receipt(10_000, entry().transferCode, later(2), "FT9");
    await service.onReceiptParsed(short, later(2));
    await service.onReceiptParsed(short, later(2));
    expect(new Set(events.filter((e) => e.type === "penalty.issued").map((e) => e.id)).size).toBe(
      2,
    );
    const r = await service.onReceiptParsed(
      receipt(80_000, entry().transferCode, later(3), "FT10"),
      later(3),
    );
    expect(r.status).toBe("paid");
  });

  it("ignores a transfer that does not name an entry", async () => {
    const { service, events } = setup();
    await service.onOverspendDetected(overspend(50_000), T0);
    const r = await service.onReceiptParsed(receipt(10_000, "hello", later(2)), later(2));
    expect(r).toEqual({ status: "ignored" });
    expect(events.filter((e) => e.type === "penalty.issued")).toHaveLength(1);
  });
});
