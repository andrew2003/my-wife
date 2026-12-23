import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  DEFAULT_PENALTY_SETTINGS,
  InMemoryPenaltyStore,
  createPenaltyService,
  type PenaltySettings,
} from "../src/penalty";
import { InMemoryPenaltyDebtStore } from "../src/penalty-source";
import { createTrialService, InMemoryTrialStore } from "../src/trial";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const CAT = "55555555-5555-4555-8555-555555555555";
const T0 = new Date("2026-11-30T03:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

/** `overspend.detected` as budget sends it; an excess of 0 says the overspend was removed. */
function overspend(excessVnd: number, occurredAt: Date): EventEnvelope {
  return {
    id: `overspend-${CYCLE}-1-${CAT}`,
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

function receipt(amountVnd: number, memo: string, sentAt: Date, ref = "FT1"): EventEnvelope {
  return {
    id: `receipt-${ref}`,
    type: "receipt.parsed",
    userId: USER,
    occurredAt: sentAt.toISOString(),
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
      occurredAt: sentAt.toISOString(),
      source: "parser",
      fxProvisional: false,
    },
  } as EventEnvelope;
}

async function setup(opts: { trial?: boolean; publishFails?: () => boolean } = {}) {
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
    publish: (e) => {
      if (opts.publishFails?.()) throw new Error("bus down");
      events.push(e);
    },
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

describe("a removed overspend (table)", () => {
  const cases = [
    { name: "a due entry is retracted", trial: false, pay: false, retracted: true },
    { name: "a suspended entry is retracted", trial: true, pay: false, retracted: true },
    { name: "a paid entry is left as it is", trial: false, pay: true, retracted: false },
  ];
  it.each(cases)("$name", async ({ trial, pay, retracted }) => {
    const s = await setup({ trial });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    if (pay) await s.service.onReceiptParsed(receipt(80_000, s.entry().transferCode, at(1)), at(1));
    const before = s.entry();
    const events = s.events.length;

    await s.service.onOverspendDetected(overspend(0, at(2)), at(2));
    await s.service.onOverspendDetected(overspend(0, at(3)), at(3));

    expect(Boolean(s.entry().retractedAt)).toBe(retracted);
    expect(s.entry()).toMatchObject({ amountVnd: before.amountVnd, status: before.status });
    expect(s.audits("penalty.retracted")).toHaveLength(retracted ? 1 : 0);
    expect(s.audits("penalty.retract_skipped")).toHaveLength(retracted ? 0 : 1);
    expect(s.events).toHaveLength(events);
  });

  it("audits why, with the amount that is no longer due", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(2)), at(2));
    const audit = s.audits("penalty.retracted")[0]!;
    expect(audit).toMatchObject({
      at: at(2).toISOString(),
      detail: {
        reason: "overspend_removed",
        sourceEventId: `overspend-${CYCLE}-1-${CAT}`,
        fromVnd: 80_000,
        excessVnd: 0,
        status: "due",
      },
    });
    expect(s.entry().auditRefs).toContain(audit.id);
    expect(s.entry().retractedAt).toBe(at(2).toISOString());
  });

  it("takes a retracted suspended penalty out of the trial total", async () => {
    const s = await setup({ trial: true });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    expect(s.trialStore.suspended(USER)[0]).toMatchObject({ amountVnd: 0 });
  });

  it("is neither made due nor audited as due when the trial settles", async () => {
    const s = await setup({ trial: true });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    const lines = [{ entryId: s.entry().id, installments: [] }];
    await s.service.onTrialSettled(USER, lines, at(30 * 24));
    expect(s.entry()).toMatchObject({ status: "suspended" });
    expect(s.audits("penalty.due")).toHaveLength(0);
    expect(s.events.map((e) => e.type)).toEqual(["penalty.suspended"]);
  });

  it.each([
    { name: "the trial ledger has settled it", ledger: true, state: "settled" as const },
    { name: "the trial is settled, its ledger not yet", ledger: false, state: "settled" as const },
  ])("is asked for when it comes back after $name", async ({ ledger, state }) => {
    const s = await setup({ trial: true });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    const lines = [{ entryId: s.entry().id, installments: [] }];
    // What the trial job does: the penalty ledger first, then the trial's own records.
    await s.service.onTrialSettled(USER, lines, at(30 * 24));
    s.trialStore.update(USER, { state });
    if (ledger) s.trialStore.markDue(USER, lines);

    await s.service.onOverspendDetected(overspend(50_000, at(31 * 24)), at(31 * 24));
    expect(s.entry()).toMatchObject({ status: "due", amountVnd: 50_000 });
    expect(s.audits("penalty.due")).toHaveLength(1);
    expect(s.events.map((e) => e.type)).toEqual(["penalty.suspended", "penalty.issued"]);
  });

  it("does not send a request still owed for a retracted entry", async () => {
    let down = true;
    const s = await setup({ publishFails: () => down });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    down = false;
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    expect(s.events).toHaveLength(0);
  });

  it("an older redelivery of the overspend does not bring the penalty back", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(2)), at(2));
    const r = await s.service.onOverspendDetected(overspend(80_000, at(0)), at(5));
    expect(r).toMatchObject({ status: "none", amountVnd: 0 });
    expect(s.entry().retractedAt).toBeDefined();
  });

  it("an older removal does not retract a newer amount", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(80_000, at(4)), at(4));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(5));
    expect(s.entry().retractedAt).toBeUndefined();
  });

  it("creates nothing for a removal that has no penalty", async () => {
    const s = await setup();
    const r = await s.service.onOverspendDetected(overspend(0, at(0)), at(0));
    expect(r).toMatchObject({ status: "none", warnOnly: false });
    expect(s.store.list(USER)).toHaveLength(0);
  });
});

describe("an overspend redelivered after its removal found no entry", () => {
  it.each([
    { name: "older than the removal: no penalty", sent: 0, removed: 2, penalties: 0 },
    { name: "newer than the removal: a penalty", sent: 3, removed: 2, penalties: 1 },
  ])("$name", async ({ sent, removed, penalties }) => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(0, at(removed)), at(removed));
    const r = await s.service.onOverspendDetected(overspend(80_000, at(sent)), at(5));
    expect(r.amountVnd).toBe(penalties * 80_000);
    expect(s.store.list(USER)).toHaveLength(penalties);
    expect(s.events).toHaveLength(penalties);
  });

  it("keeps the latest removal when an older one arrives later", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(0, at(4)), at(4));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(5));
    await s.service.onOverspendDetected(overspend(80_000, at(2)), at(6));
    expect(s.store.list(USER)).toHaveLength(0);
  });
});

describe("the overspend comes back after a retraction", () => {
  it.each([
    { name: "with the same excess", next: 80_000 },
    { name: "with a smaller excess", next: 30_000 },
    { name: "with a larger excess", next: 90_000 },
  ])("reinstates the same entry $name", async ({ next }) => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    const before = s.entry();
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    const r = await s.service.onOverspendDetected(overspend(next, at(48)), at(48));
    expect(r).toMatchObject({ status: "due", amountVnd: next });
    expect(s.entry()).toMatchObject({
      id: before.id,
      transferCode: before.transferCode,
      amountVnd: next,
      dueDate: new Date(at(48).getTime() + 7 * DAY).toISOString(),
    });
    expect(s.entry().retractedAt).toBeUndefined();
    expect(s.audits("penalty.reinstated")[0]).toMatchObject({
      detail: { fromVnd: 80_000, toVnd: next },
    });
  });

  it("restores the suspended total", async () => {
    const s = await setup({ trial: true });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    await s.service.onOverspendDetected(overspend(30_000, at(2)), at(2));
    expect(s.trialStore.suspended(USER)[0]).toMatchObject({ amountVnd: 30_000 });
  });
});

describe("a transfer naming a retracted entry", () => {
  it("pays it when it was sent while the penalty was still due", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(2)), at(2));
    const r = await s.service.onReceiptParsed(
      receipt(80_000, s.entry().transferCode, at(1)),
      at(3),
    );
    expect(r).toEqual({ status: "paid", duplicate: false });
    expect(s.entry().status).toBe("paid");
    expect(s.entry().retractedAt).toBeUndefined();
  });

  it("asks for nothing when a raised entry got too little before the removal", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(50_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(80_000, at(1)), at(1));
    await s.service.onOverspendDetected(overspend(0, at(3)), at(3));
    const events = s.events.length;
    const r = await s.service.onReceiptParsed(
      receipt(30_000, s.entry().transferCode, at(2)),
      at(4),
    );
    expect(r).toEqual({ status: "ignored" });
    expect(s.events).toHaveLength(events);
  });

  it("changes no status when sent afterwards, and is audited once", async () => {
    const s = await setup();
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(2)), at(2));
    const late = receipt(80_000, s.entry().transferCode, at(3));
    expect(await s.service.onReceiptParsed(late, at(4))).toEqual({ status: "ignored" });
    await s.service.onReceiptParsed(late, at(5));
    expect(s.entry().status).toBe("due");
    expect(s.audits("penalty.payment_after_retraction")).toHaveLength(1);
  });
});

describe("the overspend returns while the trial is being settled", () => {
  const END = 28 * 24;
  const WEEK = 7 * 24;

  /** A retracted suspended penalty and a trial job whose settlement can be interrupted. */
  async function settling(installmentsK: number) {
    const s = await setup({ trial: true });
    s.trialStore.update(USER, { settings: { weeks: 4, installmentsK } });
    await s.service.onOverspendDetected(overspend(80_000, at(0)), at(0));
    await s.service.onOverspendDetected(overspend(0, at(1)), at(1));
    const hooks: { before?: () => Promise<unknown>; after?: () => Promise<unknown> } = {};
    const trial = createTrialService({
      store: s.trialStore,
      onSettled: async (userId, lines, now) => {
        const { before, after } = hooks;
        delete hooks.before;
        delete hooks.after;
        await before?.();
        await s.service.onTrialSettled(userId, lines, now);
        await after?.();
      },
    });
    const comeBack = (hours: number) =>
      s.service.onOverspendDetected(overspend(50_000, at(hours)), at(hours));
    return { ...s, hooks, trial, comeBack };
  }
  type Settling = Awaited<ReturnType<typeof settling>>;

  const cases: {
    name: string;
    k: number;
    run: (s: Settling) => Promise<void>;
    /** Hours after T0 at which the penalty is payable. */
    dueHours: number;
  }[] = [
    {
      name: "before the settlement reaches the penalty",
      k: 1,
      dueHours: END + WEEK,
      run: async (s) => {
        s.hooks.before = () => s.comeBack(END);
        await s.trial.runJob(at(END));
      },
    },
    {
      name: "after the settlement passed over it",
      k: 1,
      dueHours: END + WEEK,
      run: async (s) => {
        s.hooks.after = () => s.comeBack(END);
        await s.trial.runJob(at(END));
      },
    },
    {
      name: "after it was passed over, keeping the installment window",
      k: 3,
      dueHours: END + 2 * WEEK,
      run: async (s) => {
        s.hooks.after = () => s.comeBack(END);
        await s.trial.runJob(at(END));
      },
    },
    {
      name: "after a settlement that failed, before its retry",
      k: 1,
      dueHours: END + 1 + WEEK,
      run: async (s) => {
        s.hooks.after = async () => {
          throw new Error("crash");
        };
        await s.trial.runJob(at(END));
        await s.comeBack(END + 1);
      },
    },
    {
      name: "and the first write making it due fails",
      k: 1,
      dueHours: END + 1 + WEEK,
      run: async (s) => {
        s.hooks.after = async () => {
          const markDue = s.store.markDue.bind(s.store);
          s.store.markDue = () => {
            s.store.markDue = markDue;
            throw new Error("crash");
          };
          await expect(s.comeBack(END)).rejects.toThrow("crash");
        };
        await s.trial.runJob(at(END));
        await s.comeBack(END + 1);
      },
    },
  ];

  it.each(cases)("becomes due once when it returns $name", async ({ k, run, dueHours }) => {
    const s = await settling(k);
    await run(s);
    // Later job runs and a redelivery add nothing.
    await s.trial.runJob(at(END + 2));
    await s.trial.runJob(at(END + 3));
    await s.comeBack(END + 4);

    expect(s.entry()).toMatchObject({
      status: "due",
      amountVnd: 50_000,
      dueDate: at(dueHours).toISOString(),
    });
    expect(s.entry().retractedAt).toBeUndefined();
    expect(s.audits("penalty.due")).toHaveLength(1);
    expect(s.events.map((e) => e.type)).toEqual(["penalty.suspended", "penalty.issued"]);
  });

  it("audits the pass-over once, however often the settlement is retried", async () => {
    const s = await settling(1);
    const lines = [{ entryId: s.entry().id, installments: [] }];
    await s.service.onTrialSettled(USER, lines, at(END));
    await s.service.onTrialSettled(USER, lines, at(END + 1));
    expect(s.audits("penalty.settlement_skipped")).toHaveLength(1);
    expect(s.entry()).toMatchObject({ status: "suspended" });
    expect(s.events.map((e) => e.type)).toEqual(["penalty.suspended"]);
  });
});
