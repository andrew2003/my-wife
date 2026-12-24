import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryPenaltyStore, createPenaltyService } from "../src/penalty";
import { InMemoryRewardStore, createRewardService } from "../src/reward";
import { InMemoryTrialStore } from "../src/trial";
import {
  InMemoryWeeklyPenaltyStore,
  createWeeklyPenaltyService,
} from "../src/weekly-fault-penalty";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const FIRST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const AGAIN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const DAY = "2026-11-30";
const NOW = new Date("2026-12-07T00:05:00.000Z");

const fault: FaultLedgerEntry = {
  id: "f0000000-0000-4000-8000-000000000001",
  type: "no_face",
  occurredAt: "2026-12-01T10:00:00.000Z",
  signalRef: "sig-1",
  reasonRef: null,
  weightSnapshot: 2,
  points: 6,
  status: "final",
  outcome: "kept",
  faultDeadline: "2026-12-07T00:00:00.000Z",
  waiver: null,
  systemCause: null,
  honestReason: false,
};

const closed = (weekId: string, userId = USER): EventEnvelope =>
  ({
    id: `evt-${weekId}-${userId}`,
    type: "week.closed",
    userId,
    occurredAt: "2026-12-07T00:00:00.000Z",
    schemaVersion: 1,
    payload: { weekId, firstDay: DAY, weekIndexInCycle: 1 } satisfies EventPayload<"week.closed">,
  }) as EventEnvelope;

function setup(opts: { dirty: boolean }) {
  const faultStore = new InMemoryFaultStore();
  if (opts.dirty) {
    for (const user of [USER, OTHER])
      faultStore.insertOnce(user, fault, { id: "a-1", faultId: fault.id } as never);
  }
  const penaltyStore = new InMemoryPenaltyStore();
  const published: EventEnvelope[] = [];
  const publish = (e: EventEnvelope) => void published.push(e);
  const penalties = createPenaltyService({
    store: penaltyStore,
    trialStore: new InMemoryTrialStore(),
    publish,
  });
  const weekly = createWeeklyPenaltyService({
    faultStore,
    weeklyStore: new InMemoryWeeklyPenaltyStore(),
    penalties,
    readSettings: async () => ({
      thresholds: [{ points: 6, amountVnd: 20_000 }],
      weeklyCapVnd: 60_000,
    }),
  });
  const rewards = createRewardService({
    faultStore,
    store: new InMemoryRewardStore(),
    publish,
    readSettings: async () => ({ cleanStreakDays: 7, unlockAmountVnd: 30_000, categoryId: null }),
  });
  const issued = (type: string, userId = USER) =>
    published.filter((e) => e.type === type && e.userId === userId).length;
  return { weekly, rewards, penaltyStore, issued };
}

const ORDERS = [
  { name: "one after the other", run: "sequential" },
  { name: "at the same time", run: "concurrent" },
] as const;

async function both<T>(run: "sequential" | "concurrent", work: (weekId: string) => Promise<T>) {
  if (run === "concurrent") return Promise.all([work(FIRST), work(AGAIN)]);
  return [await work(FIRST), await work(AGAIN)];
}

describe("one weekly settlement per user and first day", () => {
  it.each(ORDERS)("charges one penalty when both weeks close $name", async ({ run }) => {
    const t = setup({ dirty: true });
    const results = await both(run, (id) => t.weekly.onWeekClosed(closed(id), NOW));
    expect(results.map((r) => r.duplicate).sort()).toEqual([false, true]);
    expect(results.filter((r) => r.penaltyId !== null)).toHaveLength(1);
    expect(t.penaltyStore.list(USER)).toHaveLength(1);
    expect(t.issued("penalty.issued")).toBe(1);
    // A redelivery of either close changes nothing.
    await both("sequential", (id) => t.weekly.onWeekClosed(closed(id), NOW));
    expect(t.penaltyStore.list(USER)).toHaveLength(1);
  });

  it.each(ORDERS)("unlocks one reward when both weeks close $name", async ({ run }) => {
    const t = setup({ dirty: false });
    const results = await both(run, (id) => t.rewards.onWeekClosed(closed(id), NOW));
    expect(results.map((r) => r.unlocked).sort()).toEqual([false, true]);
    expect(t.issued("reward.unlocked")).toBe(1);
    await both("sequential", (id) => t.rewards.onWeekClosed(closed(id), NOW));
    expect(t.issued("reward.unlocked")).toBe(1);
  });

  it("settles the same first day of another user", async () => {
    const t = setup({ dirty: true });
    await t.weekly.onWeekClosed(closed(FIRST), NOW);
    const other = await t.weekly.onWeekClosed(closed(AGAIN, OTHER), NOW);
    expect(other).toMatchObject({ duplicate: false, issuedVnd: 20_000 });
    expect(t.penaltyStore.list(OTHER)).toHaveLength(1);
  });

  it("settles once when both closes waited for the week to end", async () => {
    const t = setup({ dirty: true });
    const early = new Date("2026-12-03T00:00:00.000Z");
    await t.weekly.onWeekClosed(closed(FIRST), early);
    await t.weekly.onWeekClosed(closed(AGAIN), early);
    await t.weekly.runDeferred(NOW);
    expect(await t.weekly.runDeferred(NOW)).toEqual([]);
    expect(t.penaltyStore.list(USER)).toHaveLength(1);
  });

  // Both rows exist only where the week was settled twice before the constraint.
  it.each([
    { row: "the original", weekId: FIRST, charges: 1 },
    { row: "a repeated row", weekId: AGAIN, charges: 0 },
  ])("completes an owed penalty only for $row", async ({ weekId, charges }) => {
    const penaltyStore = new InMemoryPenaltyStore();
    const record = (id: string) => ({
      id,
      weekId: id,
      firstDay: DAY,
      sourceEventId: "evt",
      computedAt: NOW.toISOString(),
      points: 6,
      faultIds: [],
      thresholds: [],
      weeklyCapVnd: 60_000,
      carriedInVnd: 0,
      rawPenaltyVnd: 20_000,
      issuedVnd: 20_000,
      carryOutVnd: 0,
      penaltyId: null,
    });
    class LegacyStore extends InMemoryWeeklyPenaltyStore {
      override find(userId: string, id: string) {
        return super.find(userId, id) ?? record(id);
      }
    }
    const weeklyStore = new LegacyStore();
    weeklyStore.insertOnce(USER, record(FIRST));
    const weekly = createWeeklyPenaltyService({
      faultStore: new InMemoryFaultStore(),
      weeklyStore,
      penalties: createPenaltyService({
        store: penaltyStore,
        trialStore: new InMemoryTrialStore(),
      }),
    });
    await weekly.onWeekClosed(closed(weekId), NOW);
    expect(penaltyStore.list(USER)).toHaveLength(charges);
  });
});
