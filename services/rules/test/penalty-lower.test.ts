import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  DEFAULT_PENALTY_SETTINGS,
  InMemoryPenaltyStore,
  createPenaltyService,
  type PenaltySettings,
} from "../src/penalty";
import { InMemoryPenaltyDebtStore } from "../src/penalty-source";
import { InMemoryTrialStore } from "../src/trial";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const CAT = "55555555-5555-4555-8555-555555555555";
const T0 = new Date("2026-11-30T03:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

/** `overspend.detected` as budget sends it; `occurredAt` is when budget computed the week. */
function overspend(excessVnd: number, occurredAt: Date): EventEnvelope {
  return {
    id: `overspend-${CYCLE}-1-${CAT}-${occurredAt.toISOString()}`,
    type: "overspend.detected",
    userId: USER,
    occurredAt: occurredAt.toISOString(),
    schemaVersion: 1,
    payload: {
      cycleId: CYCLE,
      weekIndex: 1,
      categoryId: CAT,
      priority: "want",
      weeklyLimitVnd: 200_000,
      spentVnd: 200_000 + excessVnd,
      excessVnd,
    },
  } as EventEnvelope;
}

function receipt(amountVnd: number, memo: string, occurredAt: Date): EventEnvelope {
  return {
    id: "receipt-FT1",
    type: "receipt.parsed",
    userId: USER,
    occurredAt: occurredAt.toISOString(),
    schemaVersion: 1,
    payload: {
      receiptId: "99999999-9999-4999-8999-999999999999",
      bankTransactionRef: "FT1",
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

function setup(opts: { trial?: boolean } = {}) {
  const events: EventEnvelope[] = [];
  const settings: PenaltySettings = { ...DEFAULT_PENALTY_SETTINGS, overspendPercent: 100 };
  const trialStore = new InMemoryTrialStore();
  if (opts.trial) {
    trialStore.create({
      userId: USER,
      settings: { weeks: 4, installmentsK: 1 },
      startedAt: T0.toISOString(),
      endsAt: new Date(T0.getTime() + 28 * DAY).toISOString(),
      state: "active",
      startedPublished: true,
      endedPublished: false,
      settledPublished: false,
    });
  }
  const store = new InMemoryPenaltyStore();
  let n = 0;
  const service = createPenaltyService({
    store,
    trialStore,
    debtStore: new InMemoryPenaltyDebtStore(),
    publish: (e) => void events.push(e),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    readSettings: async () => ({ ...settings }),
  });
  const entry = () => {
    expect(store.list(USER)).toHaveLength(1);
    return store.list(USER)[0]!;
  };
  const audits = (action: string) => store.audit(USER).filter((a) => a.action === action);
  return { service, store, trialStore, events, settings, entry, audits };
}

describe("a smaller excess for an unpaid overspend penalty (table)", () => {
  const cases = [
    {
      name: "correction lowers the amount",
      first: 80_000,
      next: 30_000,
      amount: 30_000,
      lowered: 1,
    },
    { name: "one VND lower", first: 80_000, next: 79_999, amount: 79_999, lowered: 1 },
    {
      name: "same excess changes nothing",
      first: 80_000,
      next: 80_000,
      amount: 80_000,
      lowered: 0,
    },
    { name: "zero excess keeps the entry", first: 80_000, next: 0, amount: 80_000, lowered: 0 },
  ];
  it.each(cases)("$name", async ({ first, next, amount, lowered }) => {
    const { service, entry, audits } = setup();
    await service.onOverspendDetected(overspend(first, at(0)), at(0));
    const r = await service.onOverspendDetected(overspend(next, at(2)), at(2));
    expect(r).toMatchObject({ status: "due", amountVnd: amount, duplicate: true });
    expect(entry().amountVnd).toBe(amount);
    expect(audits("penalty.created")).toHaveLength(1);
    expect(audits("penalty.lowered")).toHaveLength(lowered);
  });

  it("audits the old and new amount and keeps the code and the due date", async () => {
    const { service, entry, audits, events } = setup();
    await service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    const before = entry();
    await service.onOverspendDetected(overspend(30_000, at(2)), at(2));
    await service.onOverspendDetected(overspend(30_000, at(3)), at(3));

    expect(entry()).toMatchObject({
      id: before.id,
      transferCode: before.transferCode,
      dueDate: before.dueDate,
    });
    expect(audits("penalty.lowered")).toHaveLength(1);
    const audit = audits("penalty.lowered")[0]!;
    expect(audit).toMatchObject({
      penaltyId: before.id,
      at: at(2).toISOString(),
      detail: { fromVnd: 80_000, toVnd: 30_000, excessVnd: 30_000, status: "due" },
    });
    expect(entry().auditRefs).toContain(audit.id);
    expect(events.map((e) => e.type)).toEqual(["penalty.issued"]);
  });

  it("an older redelivered event does not change the lowered amount", async () => {
    const { service, entry, audits } = setup();
    await service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await service.onOverspendDetected(overspend(30_000, at(2)), at(2));
    const r = await service.onOverspendDetected(overspend(80_000, at(0)), at(5));
    expect(r).toMatchObject({ amountVnd: 30_000, duplicate: true });
    expect(entry().amountVnd).toBe(30_000);
    expect(audits("penalty.raised")).toHaveLength(0);
    expect(audits("penalty.lowered")).toHaveLength(1);
  });

  it("an older event with a smaller excess does not lower a newer amount", async () => {
    const { service, entry, audits } = setup();
    await service.onOverspendDetected(overspend(80_000, at(4)), at(4));
    await service.onOverspendDetected(overspend(30_000, at(1)), at(5));
    expect(entry().amountVnd).toBe(80_000);
    expect(audits("penalty.lowered")).toHaveLength(0);
  });

  it("an older event does not undo a raise either", async () => {
    const { service, entry } = setup();
    await service.onOverspendDetected(overspend(50_000, at(0)), at(0));
    await service.onOverspendDetected(overspend(80_000, at(3)), at(3));
    await service.onOverspendDetected(overspend(60_000, at(1)), at(4));
    expect(entry().amountVnd).toBe(80_000);
  });

  it("uses the percent recorded at creation", async () => {
    const { service, settings, entry } = setup();
    settings.overspendPercent = 50;
    await service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    settings.overspendPercent = 100;
    await service.onOverspendDetected(overspend(30_000, at(1)), at(1));
    expect(entry().amountVnd).toBe(15_000);
  });

  it("lowers a suspended penalty and the suspended total of the trial", async () => {
    const { service, trialStore, entry, events } = setup({ trial: true });
    await service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    const r = await service.onOverspendDetected(overspend(30_000, at(1)), at(1));
    expect(r).toMatchObject({ status: "suspended", amountVnd: 30_000 });
    expect(entry()).toMatchObject({ status: "suspended", amountVnd: 30_000 });
    expect(trialStore.suspended(USER)[0]).toMatchObject({ id: entry().id, amountVnd: 30_000 });
    expect(events.map((e) => e.type)).toEqual(["penalty.suspended"]);
  });

  it("a transfer for the lowered amount pays the entry", async () => {
    const { service, entry } = setup();
    await service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await service.onOverspendDetected(overspend(30_000, at(1)), at(1));
    const r = await service.onReceiptParsed(receipt(30_000, entry().transferCode, at(2)), at(2));
    expect(r).toEqual({ status: "paid", duplicate: false });
    expect(entry()).toMatchObject({ status: "paid", amountVnd: 30_000 });
  });

  it("never lowers a paid penalty", async () => {
    const { service, entry, audits } = setup();
    await service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await service.onReceiptParsed(receipt(80_000, entry().transferCode, at(1)), at(1));
    const r = await service.onOverspendDetected(overspend(30_000, at(2)), at(2));
    expect(r).toMatchObject({ amountVnd: 80_000, duplicate: true });
    expect(entry()).toMatchObject({ status: "paid", amountVnd: 80_000 });
    expect(audits("penalty.lowered")).toHaveLength(0);
  });
});
