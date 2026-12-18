import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryRewardStore, createRewardService } from "../src/reward";
import {
  InMemoryWeeklyPenaltyStore,
  createWeeklyPenaltyService,
  userWeekWindow,
} from "../src/weekly-fault-penalty";

const USER = "11111111-1111-4111-8111-111111111111";
const ZONE = "Asia/Ho_Chi_Minh";
const NOW = new Date("2026-12-07T00:05:00.000Z");
const WEEK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";

const weekClosed = (firstDay = "2026-11-30"): EventEnvelope =>
  ({
    id: "evt-week",
    type: "week.closed",
    userId: USER,
    occurredAt: NOW.toISOString(),
    schemaVersion: 1,
    payload: {
      weekId: WEEK_ID,
      firstDay,
      weekIndexInCycle: 1,
    } satisfies EventPayload<"week.closed">,
  }) as EventEnvelope;

const fault = (n: number, occurredAt: string, points: number): FaultLedgerEntry => ({
  id: `f0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  type: "no_face",
  occurredAt,
  signalRef: `sig-${n}`,
  reasonRef: null,
  weightSnapshot: 2,
  points,
  status: "final",
  outcome: "kept",
  faultDeadline: "2026-12-06T17:00:00.000Z",
  waiver: null,
  systemCause: null,
  honestReason: false,
});

async function seed(list: FaultLedgerEntry[]) {
  const faultStore = new InMemoryFaultStore();
  for (const f of list) {
    await faultStore.insertOnce(USER, f, { id: `a-${f.id}`, faultId: f.id } as never);
  }
  return faultStore;
}

function weekly(
  faultStore: InMemoryFaultStore,
  extra: { faultsDrained?: (upTo: Date) => Promise<boolean>; zone?: string } = {},
) {
  const issued: number[] = [];
  const svc = createWeeklyPenaltyService({
    faultStore,
    weeklyStore: new InMemoryWeeklyPenaltyStore(),
    penalties: {
      issueMonitoring: async (_u: string, input: { amountVnd: number }) => {
        issued.push(input.amountVnd);
        return { penaltyId: "p1" } as never;
      },
    } as never,
    readSettings: async () => ({
      thresholds: [{ points: 6, amountVnd: 50_000 }],
      weeklyCapVnd: 500_000,
    }),
    readTimeZone: async () => extra.zone ?? ZONE,
    faultsDrained: extra.faultsDrained,
  });
  return { svc, issued };
}

describe("userWeekWindow", () => {
  it.each([
    ["Asia/Ho_Chi_Minh", "2026-11-29T17:00:00.000Z", "2026-12-06T17:00:00.000Z"],
    ["UTC", "2026-11-30T00:00:00.000Z", "2026-12-07T00:00:00.000Z"],
    ["America/New_York", "2026-11-30T05:00:00.000Z", "2026-12-07T05:00:00.000Z"],
  ])("is seven local days in %s", (zone, from, to) => {
    const w = userWeekWindow("2026-11-30", zone);
    expect([w.from.toISOString(), w.to.toISOString()]).toEqual([from, to]);
  });
});

describe("week.closed follows the user's week, not Monday 00:00 UTC", () => {
  // Week 2026-11-30 in Ho Chi Minh City: 2026-11-29T17:00Z up to 2026-12-06T17:00Z.
  const table = [
    {
      name: "inside the local week, before the UTC Monday",
      at: "2026-11-29T20:00:00.000Z",
      count: true,
    },
    { name: "inside both", at: "2026-12-02T03:00:00.000Z", count: true },
    {
      name: "UTC Sunday evening, already the next local week",
      at: "2026-12-06T18:00:00.000Z",
      count: false,
    },
    { name: "just before the local week", at: "2026-11-29T16:59:00.000Z", count: false },
  ];
  it.each(table)("weekly penalty: $name", async ({ at, count }) => {
    const { svc, issued } = weekly(await seed([fault(1, at, 6)]));
    const out = await svc.onWeekClosed(weekClosed(), NOW);
    expect(out.points).toBe(count ? 6 : 0);
    expect(issued).toEqual(count ? [50_000] : []);
  });
  it.each(table)("reward: $name", async ({ at, count }) => {
    const svc = createRewardService({
      faultStore: await seed([fault(1, at, 6)]),
      store: new InMemoryRewardStore(),
      readTimeZone: async () => ZONE,
    });
    expect((await svc.onWeekClosed(weekClosed(), NOW)).clean).toBe(!count);
  });
});

describe("week computations wait for the fault stream to drain", () => {
  const at = "2026-12-02T03:00:00.000Z";
  it("weekly penalty waits while a fault event is queued, then computes", async () => {
    let drained = false;
    const asked: Date[] = [];
    const { svc, issued } = weekly(await seed([fault(1, at, 6)]), {
      faultsDrained: async (upTo) => (asked.push(upTo), drained),
    });
    const first = await svc.onWeekClosed(weekClosed(), NOW);
    expect(first.waiting).toBe(true);
    expect(issued).toEqual([]);
    expect(asked[0]).toEqual(NOW);
    drained = true;
    const done = await svc.runDeferred(NOW);
    expect(done).toHaveLength(1);
    expect(issued).toEqual([50_000]);
  });
  it("a bus that cannot answer keeps the week waiting", async () => {
    const { svc, issued } = weekly(await seed([fault(1, at, 6)]), {
      faultsDrained: async () => {
        throw new Error("bus down");
      },
    });
    expect((await svc.onWeekClosed(weekClosed(), NOW)).waiting).toBe(true);
    expect(issued).toEqual([]);
  });
  it("reward is not judged clean while a fault event is queued", async () => {
    let drained = false;
    const svc = createRewardService({
      faultStore: await seed([]),
      store: new InMemoryRewardStore(),
      readTimeZone: async () => ZONE,
      faultsDrained: async () => drained,
    });
    expect((await svc.onWeekClosed(weekClosed(), NOW)).waiting).toBe(true);
    drained = true;
    const done = await svc.runDeferred(NOW);
    expect(done.map((r) => r.clean)).toEqual([true]);
  });
});
