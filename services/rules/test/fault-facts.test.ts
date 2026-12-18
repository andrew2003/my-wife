import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  FaultEntrySchema,
  ListFaultsResponseSchema,
  ListPenaltiesResponseSchema,
  FaultTypeSchema,
  type EventEnvelope,
  type FaultType,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryFaultStore, createFaultService, toPublicFault } from "../src/fault";
import { InMemoryPenaltyStore, createPenaltyService } from "../src/penalty";
import { InMemoryTrialStore } from "../src/trial";
import {
  InMemoryWeeklyPenaltyStore,
  createWeeklyPenaltyService,
} from "../src/weekly-fault-penalty";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const WEEK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const NOW = new Date("2026-12-16T05:00:00.000Z");

function ids() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
}

const detected = (type: FaultType, extra: Record<string, unknown> = {}): EventEnvelope =>
  ({
    id: `e-${type}`,
    type: "fault.detected",
    userId: USER,
    occurredAt: "2026-12-16T01:15:00.000Z",
    schemaVersion: 1,
    payload: {
      signalRef: `sig-${type}`,
      type,
      occurredAt: "2026-12-16T01:15:00.000Z",
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
      ...extra,
    },
  }) as EventEnvelope;

const BLOCK = {
  title: "Deep work",
  expectedAt: "2026-12-16T01:00:00.000Z",
  actualAt: "2026-12-16T01:15:00.000Z",
};

describe("faults carry the block facts and the week", () => {
  // Wednesday 2026-12-16 UTC: the UTC week starts on Monday 2026-12-14.
  const table = FaultTypeSchema.options.flatMap((type) => [
    {
      name: `${type} on a block`,
      type,
      block: BLOCK,
      expected: { ...BLOCK, spanSeconds: 900 },
    },
    {
      name: `${type} on a block that never started`,
      type,
      block: { title: "Deep work", expectedAt: BLOCK.expectedAt, actualAt: null },
      expected: {
        title: "Deep work",
        expectedAt: BLOCK.expectedAt,
        actualAt: null,
        spanSeconds: null,
      },
    },
    { name: `${type} with no block`, type, block: undefined, expected: null },
  ]);

  it.each(table)("$name", async ({ type, block, expected }) => {
    const store = new InMemoryFaultStore();
    const service = createFaultService({ store, newId: ids() });
    await service.onFaultDetected(detected(type, block ? { block } : {}), NOW);
    const [entry] = await store.list(USER);
    const pub = toPublicFault(entry!);
    expect(FaultEntrySchema.safeParse(pub).success).toBe(true);
    expect(pub.block).toEqual(expected);
    expect(pub.weekFirstDay).toBe("2026-12-14");
  });

  it("an early actual time gives a positive span", async () => {
    const store = new InMemoryFaultStore();
    const service = createFaultService({ store, newId: ids() });
    await service.onFaultDetected(
      detected("late_start", { block: { ...BLOCK, actualAt: "2026-12-16T00:50:00.000Z" } }),
      NOW,
    );
    expect((await store.list(USER))[0]!.block?.spanSeconds).toBe(600);
  });

  it("uses the user's local week start when the calendar is known", async () => {
    const store = new InMemoryFaultStore();
    const service = createFaultService({
      store,
      newId: ids(),
      weekFirstDayOf: async () => "2026-12-13",
    });
    await service.onFaultDetected(detected("late_start", { block: BLOCK }), NOW);
    expect((await store.list(USER))[0]!.weekFirstDay).toBe("2026-12-13");
  });

  it("the fault list route returns the facts and parses", async () => {
    const store = new InMemoryFaultStore();
    const service = createFaultService({ store, newId: ids() });
    await service.onFaultDetected(detected("late_start", { block: BLOCK }), NOW);
    const app = createApp(config, { faultStore: store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/faults", headers: { "x-user-id": USER } });
    const parsed = ListFaultsResponseSchema.parse(res.json());
    expect(parsed.ok && parsed.data.faults[0]).toMatchObject({
      block: { title: "Deep work", spanSeconds: 900 },
      weekFirstDay: "2026-12-14",
    });
  });
});

describe("a weekly penalty names its week", () => {
  it("lists weekFirstDay on the monitoring entry", async () => {
    const faultStore = new InMemoryFaultStore();
    const penaltyStore = new InMemoryPenaltyStore();
    const penalties = createPenaltyService({
      store: penaltyStore,
      trialStore: new InMemoryTrialStore(),
      newId: ids(),
    } as never);
    const weekly = createWeeklyPenaltyService({
      faultStore,
      weeklyStore: new InMemoryWeeklyPenaltyStore(),
      penalties,
      readSettings: async () => ({
        thresholds: [{ points: 1, amountVnd: 20_000 }],
        weeklyCapVnd: 60_000,
      }),
      newId: ids(),
    });
    await faultStore.insertOnce(
      USER,
      {
        id: "f0000000-0000-4000-8000-000000000001",
        type: "no_face",
        occurredAt: "2026-11-24T10:00:00.000Z",
        signalRef: "s1",
        reasonRef: null,
        weightSnapshot: 2,
        points: 2,
        status: "final",
        outcome: "kept",
        faultDeadline: "2026-12-07T00:00:00.000Z",
        waiver: null,
        systemCause: null,
        honestReason: false,
      },
      { id: "a1" } as never,
    );
    await weekly.onWeekClosed(
      {
        id: "w1",
        type: "week.closed",
        userId: USER,
        occurredAt: "2026-11-30T00:00:00.000Z",
        schemaVersion: 1,
        payload: { weekId: WEEK, firstDay: "2026-11-23" },
      } as EventEnvelope,
      NOW,
    );
    const app = createApp(config, { penaltyStore, now: () => NOW });
    const res = await app.inject({
      method: "GET",
      url: "/penalties",
      headers: { "x-user-id": USER },
    });
    const parsed = ListPenaltiesResponseSchema.parse(res.json());
    expect(parsed.ok && parsed.data.penalties).toHaveLength(1);
    expect(parsed.ok && parsed.data.penalties[0]!.weekFirstDay).toBe("2026-11-23");
  });

  it("a penalty of another source has no week", async () => {
    const penaltyStore = new InMemoryPenaltyStore();
    penaltyStore.insertOnce(
      USER,
      {
        id: "p1",
        source: "overspend",
        amountVnd: 1000,
        status: "due",
        dueDate: "2026-12-20T00:00:00.000Z",
        transferCode: "MW-PH-C1",
        sourceKey: "k",
        auditRefs: [],
        issuedAt: NOW.toISOString(),
        contractId: null,
      },
      { id: "a" } as never,
    );
    const app = createApp(config, { penaltyStore, now: () => NOW });
    const res = await app.inject({
      method: "GET",
      url: "/penalties",
      headers: { "x-user-id": USER },
    });
    const parsed = ListPenaltiesResponseSchema.parse(res.json());
    expect(parsed.ok && parsed.data.penalties[0]!.weekFirstDay).toBeNull();
  });
});
