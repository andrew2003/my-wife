import { describe, expect, it } from "vitest";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import {
  computeTrialEnd,
  computeTrialStart,
  isInTrialWeeks,
  createTrialService,
  InMemoryTrialStore,
  settleTrial,
  type SuspendedEntry,
} from "../src/trial";

const USER = "11111111-1111-4111-8111-111111111111";
const CONTRACT = "33333333-3333-4333-8333-333333333333";
const CYCLE = "22222222-2222-4222-8222-222222222222";
// Wednesday 10:00 in Asia/Ho_Chi_Minh; the next Monday week start is 2026-11-30T00:00+07:00.
const T0 = new Date("2026-11-25T03:00:00.000Z");
const START = new Date("2026-11-29T17:00:00.000Z");
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

function ids() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
}
const entry = (id: string, amountVnd: number): SuspendedEntry => ({
  id,
  source: "monitoring",
  amountVnd,
});
const signed = (): EventEnvelope =>
  ({
    id: "44444444-4444-4444-8444-444444444444",
    type: "contract.signed",
    userId: USER,
    occurredAt: T0.toISOString(),
    schemaVersion: 1,
    payload: { contractId: CONTRACT, cycleId: CYCLE, version: 1 },
  }) as EventEnvelope;

function setup(settings: Partial<{ weeks: number; installmentsK: number }> = {}) {
  const events: EventEnvelope[] = [];
  const store = new InMemoryTrialStore();
  const service = createTrialService({
    store,
    publish: (e) => void events.push(e),
    newId: ids(),
    readSettings: async () => ({
      weeks: settings.weeks ?? SETTINGS["trial.weeks"].default,
      installmentsK: settings.installmentsK ?? SETTINGS["trial.installments_k"].default,
    }),
  });
  const types = () => events.map((e) => e.type);
  return { events, store, service, types };
}

describe("computeTrialEnd", () => {
  const cases = [
    { name: "default weeks", weeks: 4, end: "2026-12-23T03:00:00.000Z" },
    { name: "one week", weeks: 1, end: "2026-12-02T03:00:00.000Z" },
  ];
  it.each(cases)("$name", ({ weeks, end }) => {
    expect(computeTrialEnd(T0, weeks).toISOString()).toBe(end);
  });
});

describe("settleTrial", () => {
  const at = T0;
  const week = (n: number) => new Date(at.getTime() + n * WEEK).toISOString();
  const cases = [
    {
      name: "single payment keeps the whole amount due at settle time",
      entries: [entry("a", 50_000)],
      k: 1,
      expected: [{ entryId: "a", installments: [{ amountVnd: 50_000, dueDate: week(0) }] }],
    },
    {
      name: "three equal installments one week apart",
      entries: [entry("a", 60_000)],
      k: 3,
      expected: [
        {
          entryId: "a",
          installments: [
            { amountVnd: 20_000, dueDate: week(0) },
            { amountVnd: 20_000, dueDate: week(1) },
            { amountVnd: 20_000, dueDate: week(2) },
          ],
        },
      ],
    },
    {
      name: "remainder goes to the last installment so the total is exact",
      entries: [entry("a", 20_001)],
      k: 2,
      expected: [
        {
          entryId: "a",
          installments: [
            { amountVnd: 10_000, dueDate: week(0) },
            { amountVnd: 10_001, dueDate: week(1) },
          ],
        },
      ],
    },
    { name: "no entries gives no schedule", entries: [], k: 3, expected: [] },
  ];
  it.each(cases)("$name", ({ entries, k, expected }) => {
    expect(settleTrial({ entries, installmentsK: k, settledAt: at })).toEqual(expected);
  });
});

describe("computeTrialStart", () => {
  const cases = [
    { name: "Wednesday signing starts next Monday", at: T0, start: START.toISOString() },
    {
      name: "Monday signing starts the following Monday, not today",
      at: new Date("2026-11-29T17:00:00.000Z"),
      start: "2026-12-06T17:00:00.000Z",
    },
    {
      name: "Sunday evening local (Monday UTC is not yet local Monday)",
      at: new Date("2026-11-29T16:59:00.000Z"),
      start: START.toISOString(),
    },
  ];
  it.each(cases)("$name", ({ at, start }) => {
    expect(computeTrialStart(at, { timeZone: "Asia/Ho_Chi_Minh", weekStartDay: "monday" })).toEqual(
      new Date(start),
    );
  });
  it("honors a Sunday week start", () => {
    expect(
      computeTrialStart(T0, { timeZone: "Asia/Ho_Chi_Minh", weekStartDay: "sunday" }).toISOString(),
    ).toBe("2026-11-28T17:00:00.000Z");
  });
});

describe("trial lifecycle", () => {
  it("starts at the next week start and counts whole weeks from there", async () => {
    const { events, store, service } = setup();
    await service.onContractSigned(signed(), T0);
    await service.onContractSigned(signed(), T0);
    const started = events.filter((e) => e.type === "trial.started");
    expect(started).toHaveLength(1);
    expect(started[0]!.payload).toEqual({
      weeks: 4,
      installmentsK: 1,
      endsAt: computeTrialEnd(START, 4).toISOString(),
    });
    const t = store.find(USER)!;
    expect(t.startedAt).toBe(START.toISOString());
    // The partial signing week is not a trial week; the first counted week starts at START.
    expect(isInTrialWeeks(t, new Date(START.getTime() - 1))).toBe(false);
    expect(isInTrialWeeks(t, START)).toBe(true);
    expect(isInTrialWeeks(t, new Date(START.getTime() + 4 * WEEK - 1))).toBe(true);
    expect(isInTrialWeeks(t, new Date(START.getTime() + 4 * WEEK))).toBe(false);
  });

  it("a later contract of another cycle does not restart the trial", async () => {
    const { types, service } = setup();
    await service.onContractSigned(signed(), T0);
    await service.onContractSigned(signed(), new Date(T0.getTime() + 5 * WEEK));
    expect(types()).toEqual(["trial.started"]);
  });

  it("a fault of the partial week is suspended and settles with the trial", async () => {
    const { store, service } = setup();
    await service.onContractSigned(signed(), T0);
    expect(store.find(USER)!.state).toBe("active");
    store.addSuspended(USER, [entry("partial", 10_000)]);
    await service.runJob(new Date(START.getTime() + 4 * WEEK));
    expect(store.entries(USER)[0]).toMatchObject({ id: "partial", status: "due" });
  });

  it("does nothing before the trial end", async () => {
    const { types, service } = setup();
    await service.onContractSigned(signed(), T0);
    await service.runJob(new Date(START.getTime() + 4 * WEEK - 1));
    expect(types()).toEqual(["trial.started"]);
  });

  it("at the end: trial.ended once and entries become due at once, no review window", async () => {
    const { events, store, service } = setup({ installmentsK: 2 });
    await service.onContractSigned(signed(), T0);
    store.addSuspended(USER, [entry("a", 30_000), entry("b", 20_001)]);
    const end = computeTrialEnd(START, 4);
    await service.runJob(new Date(end.getTime() - 1));
    expect(store.entries(USER).every((e) => e.status === "suspended")).toBe(true);
    await service.runJob(end);
    await service.runJob(new Date(end.getTime() + HOUR));
    expect(store.entries(USER).map((e) => [e.id, e.status, e.installments.length])).toEqual([
      ["a", "due", 2],
      ["b", "due", 2],
    ]);
    expect(store.entries(USER)[0]!.installments[0]!.dueDate).toBe(end.toISOString());
    const ended = events.filter((e) => e.type === "trial.ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]!.payload).toMatchObject({ reason: "elapsed", suspendedTotalVnd: 50_001 });
    const settled = events.filter((e) => e.type === "trial.settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toEqual({ totalVnd: 50_001, installmentsK: 2 });
    expect(events.map((e) => e.type)).toEqual(["trial.started", "trial.ended", "trial.settled"]);
  });

  it("has no final-appeal state", async () => {
    const { store, service } = setup();
    await service.onContractSigned(signed(), T0);
    await service.runJob(new Date(START.getTime() + 4 * WEEK));
    expect(store.find(USER)!.state).toBe("settled");
    expect(store.find(USER)).not.toHaveProperty("finalAppealEndsAt");
  });

  it("retries an event whose publish failed without duplicating the others", async () => {
    const events: EventEnvelope[] = [];
    let fail = true;
    const service = createTrialService({
      store: new InMemoryTrialStore(),
      publish: (e) => {
        if (e.type === "trial.ended" && fail) throw new Error("bus down");
        events.push(e);
      },
      newId: ids(),
      readSettings: async () => ({ weeks: 1, installmentsK: 1 }),
    });
    await service.onContractSigned(signed(), T0);
    const later = new Date(START.getTime() + 2 * WEEK);
    await service.runJob(later);
    fail = false;
    await service.runJob(later);
    await service.runJob(later);
    expect(events.map((e) => e.type)).toEqual(["trial.started", "trial.ended", "trial.settled"]);
  });

  describe("turning the trial off early", () => {
    const cases = [{ reason: "turned_off" as const }, { reason: "account_closing" as const }];
    it.each(cases)(
      "ends at once with reason $reason and settles in the same run",
      async ({ reason }) => {
        const { events, store, service } = setup({ weeks: 4, installmentsK: 1 });
        await service.onContractSigned(signed(), T0);
        store.addSuspended(USER, [entry("a", 40_000)]);
        const off = new Date(T0.getTime() + 2 * HOUR);
        expect(await service.endEarly(USER, reason, off)).toEqual({ ended: true });
        const ended = events.find((e) => e.type === "trial.ended")!;
        expect(ended.payload).toMatchObject({ reason, suspendedTotalVnd: 40_000 });
        expect(store.entries(USER)[0]!.status).toBe("due");
        expect(events.filter((e) => e.type === "trial.settled")).toHaveLength(1);
      },
    );
    it("is a no-op without a trial, after the trial ended, or on a repeat", async () => {
      const { events, service } = setup();
      expect(await service.endEarly(USER, "turned_off", T0)).toEqual({ ended: false });
      await service.onContractSigned(signed(), T0);
      expect(await service.endEarly(USER, "turned_off", T0)).toEqual({ ended: true });
      expect(await service.endEarly(USER, "turned_off", T0)).toEqual({ ended: false });
      expect(events.filter((e) => e.type === "trial.ended")).toHaveLength(1);
    });
  });
});
