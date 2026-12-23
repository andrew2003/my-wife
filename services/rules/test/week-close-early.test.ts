import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryRewardStore, createRewardService } from "../src/reward";
import {
  InMemoryWeeklyPenaltyStore,
  createWeeklyPenaltyService,
} from "../src/weekly-fault-penalty";

const USER = "11111111-1111-4111-8111-111111111111";
const WEEK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
/** `schedule` announces the close of week 2026-11-30 at Monday 00:00 UTC. */
const ANNOUNCED = "2026-12-07T00:00:00.000Z";

const weekClosed: EventEnvelope = {
  id: "evt-week",
  type: "week.closed",
  userId: USER,
  occurredAt: ANNOUNCED,
  schemaVersion: 1,
  payload: {
    weekId: WEEK_ID,
    firstDay: "2026-11-30",
    weekIndexInCycle: 1,
  } satisfies EventPayload<"week.closed">,
} as EventEnvelope;

const fault = (occurredAt: string): FaultLedgerEntry => ({
  id: "f0000000-0000-4000-8000-000000000001",
  type: "no_face",
  occurredAt,
  signalRef: "sig-1",
  reasonRef: null,
  weightSnapshot: 2,
  points: 6,
  status: "final",
  outcome: "kept",
  faultDeadline: occurredAt,
  waiver: null,
  systemCause: null,
  honestReason: false,
});

const addFault = (store: InMemoryFaultStore, occurredAt: string) =>
  store.insertOnce(USER, fault(occurredAt), { id: "a-1", faultId: "f-1" } as never);

function setup(zone: string) {
  const faultStore = new InMemoryFaultStore();
  // Like the ledger, one entry per source key however often it is asked for.
  const ledger = new Map<string, { amountVnd: number; factAt: string }>();
  const weekly = createWeeklyPenaltyService({
    faultStore,
    weeklyStore: new InMemoryWeeklyPenaltyStore(),
    penalties: {
      issueMonitoring: async (
        _u: string,
        input: { sourceKey: string; amountVnd: number; factAt: string },
      ) => {
        ledger.set(input.sourceKey, { amountVnd: input.amountVnd, factAt: input.factAt });
        return { penaltyId: "p1" } as never;
      },
    } as never,
    readSettings: async () => ({
      thresholds: [{ points: 6, amountVnd: 50_000 }],
      weeklyCapVnd: 500_000,
    }),
    readTimeZone: async () => zone,
  });
  const rewardStore = new InMemoryRewardStore();
  const rewards = createRewardService({
    faultStore,
    store: rewardStore,
    readTimeZone: async () => zone,
    readSettings: async () => ({ cleanStreakDays: 7, unlockAmountVnd: 100_000, categoryId: null }),
  });
  const issued = () => [...ledger.values()];
  return { faultStore, issued, weekly, rewards, rewardStore };
}

// `end` is the local midnight after Sunday 2026-12-06.
const table = [
  { zone: "America/New_York", now: ANNOUNCED, end: "2026-12-07T05:00:00.000Z", early: true },
  {
    zone: "America/New_York",
    now: "2026-12-07T04:59:59.999Z",
    end: "2026-12-07T05:00:00.000Z",
    early: true,
  },
  {
    zone: "America/New_York",
    now: "2026-12-07T05:00:00.000Z",
    end: "2026-12-07T05:00:00.000Z",
    early: false,
  },
  { zone: "Pacific/Honolulu", now: ANNOUNCED, end: "2026-12-07T10:00:00.000Z", early: true },
  { zone: "UTC", now: ANNOUNCED, end: ANNOUNCED, early: false },
  { zone: "Asia/Ho_Chi_Minh", now: ANNOUNCED, end: "2026-12-06T17:00:00.000Z", early: false },
];

describe("week.closed before the user's local week has ended", () => {
  it.each(table)(
    "weekly penalty in $zone at $now waits: $early",
    async ({ zone, now, end, early }) => {
      const { faultStore, issued, weekly } = setup(zone);
      await addFault(faultStore, "2026-12-02T15:00:00.000Z");
      const out = await weekly.onWeekClosed(weekClosed, new Date(now));
      expect(out.waiting).toBe(early);
      expect(issued()).toHaveLength(early ? 0 : 1);
      // A later tick still before the end does nothing; from the end on the week is computed once.
      if (early) expect(await weekly.runDeferred(new Date(Date.parse(end) - 1))).toEqual([]);
      expect(await weekly.runDeferred(new Date(end))).toHaveLength(early ? 1 : 0);
      expect(await weekly.runDeferred(new Date(end))).toEqual([]);
      expect((await weekly.onWeekClosed(weekClosed, new Date(end))).duplicate).toBe(true);
      expect(issued()).toEqual([
        { amountVnd: 50_000, factAt: new Date(Date.parse(end) - 1).toISOString() },
      ]);
    },
  );

  it.each(table)("reward in $zone at $now waits: $early", async ({ zone, now, end, early }) => {
    const { rewards, rewardStore } = setup(zone);
    const out = await rewards.onWeekClosed(weekClosed, new Date(now));
    expect(out.waiting).toBe(early);
    expect(out.unlocked).toBe(!early);
    expect(rewardStore.find(USER, WEEK_ID) === undefined).toBe(early);
    if (early) expect(await rewards.runDeferred(new Date(Date.parse(end) - 1))).toEqual([]);
    expect(await rewards.runDeferred(new Date(end))).toHaveLength(early ? 1 : 0);
    expect(await rewards.runDeferred(new Date(end))).toEqual([]);
    expect(rewardStore.list(USER)).toHaveLength(1);
  });

  it("counts a fault of the last local hours, reported after the early close", async () => {
    const { faultStore, issued, weekly, rewards } = setup("America/New_York");
    const early = new Date(ANNOUNCED);
    await weekly.onWeekClosed(weekClosed, early);
    await rewards.onWeekClosed(weekClosed, early);
    // Sunday 21:00 in New York.
    await addFault(faultStore, "2026-12-07T02:00:00.000Z");
    const end = new Date("2026-12-07T05:00:00.000Z");
    expect((await weekly.runDeferred(end)).map((r) => r.points)).toEqual([6]);
    expect((await rewards.runDeferred(end)).map((r) => [r.clean, r.unlocked])).toEqual([
      [false, false],
    ]);
    expect(issued().map((p) => p.amountVnd)).toEqual([50_000]);
  });
});
