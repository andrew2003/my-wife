import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryContractStore, stubContractSummary } from "../src/contract";
import { InMemoryCycleContractStore } from "../src/cycle-contract";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryPenaltyStore } from "../src/penalty";
import { InMemoryWeeklyPenaltyStore } from "../src/weekly-fault-penalty";
import type { WeeklyPenaltySettings } from "../src/weekly-penalty";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE1 = "22222222-2222-4222-8222-222222222221";
const CYCLE2 = "22222222-2222-4222-8222-222222222222";
const WEEK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
/** Monday of the week under test; cycle 1 starts three weeks earlier, cycle 2 on this day. */
const WEEK_FIRST_DAY = "2026-12-07";
const CYCLE1_FIRST_DAY = "2026-11-16";

const SIGNED: WeeklyPenaltySettings = {
  thresholds: [
    { points: 6, amountVnd: 20_000 },
    { points: 12, amountVnd: 50_000 },
  ],
  weeklyCapVnd: 40_000,
};
const SIGNED2: WeeklyPenaltySettings = {
  thresholds: [{ points: 6, amountVnd: 30_000 }],
  weeklyCapVnd: 100_000,
};
const LOOSER: WeeklyPenaltySettings = {
  thresholds: [{ points: 12, amountVnd: 1_000 }],
  weeklyCapVnd: 1_000,
};
const STRICTER: WeeklyPenaltySettings = {
  thresholds: [{ points: 1, amountVnd: 900_000 }],
  weeklyCapVnd: 900_000,
};
const NOTHING: WeeklyPenaltySettings = { thresholds: [], weeklyCapVnd: 0 };

type Step =
  | { open: string; firstDay: string }
  | { sign: string; at: string; values: WeeklyPenaltySettings }
  | { legacy: string };

const openCycle1: Step = { open: CYCLE1, firstDay: CYCLE1_FIRST_DAY };
const signCycle1: Step = { sign: CYCLE1, at: "2026-11-16T01:00:00.000Z", values: SIGNED };
const openCycle2: Step = { open: CYCLE2, firstDay: WEEK_FIRST_DAY };

/** 7 points against `SIGNED`: 20 000, under the cap. */
const signedResult = { thresholds: SIGNED.thresholds, weeklyCapVnd: 40_000, issuedVnd: 20_000 };

const rows: {
  name: string;
  steps: Step[];
  /** The settings in identity when the week is computed. */
  current: WeeklyPenaltySettings | "unavailable";
  expected: { thresholds: unknown; weeklyCapVnd: number; issuedVnd: number };
  /** Cycle whose contract priced the week; null when none did. */
  pricedBy?: string | null;
}[] = [
  {
    name: "loosened tiers and cap after signing",
    pricedBy: CYCLE1,
    steps: [openCycle1, signCycle1],
    current: LOOSER,
    expected: signedResult,
  },
  {
    name: "tightened tiers and cap after signing",
    pricedBy: CYCLE1,
    steps: [openCycle1, signCycle1],
    current: STRICTER,
    expected: signedResult,
  },
  {
    name: "tiers removed and cap zeroed after signing",
    pricedBy: CYCLE1,
    steps: [openCycle1, signCycle1],
    current: NOTHING,
    expected: signedResult,
  },
  {
    name: "identity unavailable while the signed values are known",
    pricedBy: CYCLE1,
    steps: [openCycle1, signCycle1],
    current: "unavailable",
    expected: signedResult,
  },
  {
    name: "a new cycle not signed yet keeps the previous signed values",
    pricedBy: CYCLE1,
    steps: [openCycle1, signCycle1, openCycle2],
    current: LOOSER,
    expected: signedResult,
  },
  {
    name: "a new signed cycle applies its own values",
    pricedBy: CYCLE2,
    steps: [
      openCycle1,
      signCycle1,
      openCycle2,
      { sign: CYCLE2, at: "2026-12-08T01:00:00.000Z", values: SIGNED2 },
    ],
    current: LOOSER,
    expected: { thresholds: SIGNED2.thresholds, weeklyCapVnd: 100_000, issuedVnd: 30_000 },
  },
  {
    name: "a contract signed after the week closed never reaches back",
    pricedBy: CYCLE1,
    steps: [
      openCycle1,
      signCycle1,
      openCycle2,
      { sign: CYCLE2, at: "2026-12-14T00:00:00.000Z", values: SIGNED2 },
    ],
    current: LOOSER,
    expected: signedResult,
  },
  {
    name: "a contract of a later cycle does not reach an earlier week",
    pricedBy: CYCLE1,
    steps: [
      openCycle1,
      signCycle1,
      { open: CYCLE2, firstDay: "2026-12-14" },
      { sign: CYCLE2, at: "2026-12-08T01:00:00.000Z", values: SIGNED2 },
    ],
    current: LOOSER,
    expected: signedResult,
  },
  {
    name: "a contract signed for a cycle that never opened is ignored",
    pricedBy: CYCLE1,
    steps: [
      openCycle1,
      signCycle1,
      { sign: CYCLE2, at: "2026-12-08T01:00:00.000Z", values: LOOSER },
    ],
    current: LOOSER,
    expected: signedResult,
  },
  {
    name: "a first cycle that begins inside the week covers that week",
    pricedBy: CYCLE1,
    steps: [
      { open: CYCLE1, firstDay: "2026-12-09" },
      { sign: CYCLE1, at: "2026-12-09T01:00:00.000Z", values: SIGNED },
    ],
    current: LOOSER,
    expected: signedResult,
  },
  {
    name: "a cycle signed mid-week does not take over from the previous signed values",
    pricedBy: CYCLE1,
    steps: [
      openCycle1,
      signCycle1,
      { open: CYCLE2, firstDay: "2026-12-09" },
      { sign: CYCLE2, at: "2026-12-09T01:00:00.000Z", values: SIGNED2 },
    ],
    current: LOOSER,
    expected: signedResult,
  },
  ...(
    [
      ["unsigned", []],
      ["a legacy placeholder", [{ legacy: CYCLE1 }]],
    ] as const
  ).map(([first, signing]) => ({
    name: `first cycle ${first}, the next signed mid-week covers that week`,
    pricedBy: CYCLE2,
    steps: [
      openCycle1,
      ...signing,
      { open: CYCLE2, firstDay: "2026-12-09" },
      { sign: CYCLE2, at: "2026-12-09T01:00:00.000Z", values: SIGNED },
    ],
    current: LOOSER,
    expected: signedResult,
  })),
  {
    name: "no signed contract: the current settings apply",
    pricedBy: null,
    steps: [openCycle1],
    current: SIGNED2,
    expected: { thresholds: SIGNED2.thresholds, weeklyCapVnd: 100_000, issuedVnd: 30_000 },
  },
  {
    name: "a legacy contract holding placeholders: the current settings apply",
    steps: [openCycle1, { legacy: CYCLE1 }],
    current: SIGNED2,
    expected: { thresholds: SIGNED2.thresholds, weeklyCapVnd: 100_000, issuedVnd: 30_000 },
  },
  {
    name: "a signed cap of zero with tiers is a real value, not a placeholder",
    steps: [
      openCycle1,
      {
        sign: CYCLE1,
        at: "2026-11-16T01:00:00.000Z",
        values: { thresholds: SIGNED.thresholds, weeklyCapVnd: 0 },
      },
    ],
    current: STRICTER,
    expected: { thresholds: SIGNED.thresholds, weeklyCapVnd: 0, issuedVnd: 0 },
  },
];

function faultOfSevenPoints(): FaultLedgerEntry {
  return {
    id: "f0000000-0000-4000-8000-000000000001",
    type: "no_face",
    occurredAt: "2026-12-10T03:00:00.000Z",
    signalRef: "sig-1",
    reasonRef: null,
    weightSnapshot: 7,
    points: 7,
    status: "final",
    outcome: "kept",
    faultDeadline: "2026-12-14T00:00:00.000Z",
    waiver: null,
    systemCause: null,
    honestReason: false,
  };
}

async function run(steps: Step[], current: WeeklyPenaltySettings | "unavailable") {
  let clock = new Date("2026-11-16T00:00:00.000Z");
  let signing: WeeklyPenaltySettings = SIGNED;
  let identity: WeeklyPenaltySettings | "unavailable" = "unavailable";
  const contractStore = new InMemoryContractStore();
  const faultStore = new InMemoryFaultStore();
  const weeklyPenaltyStore = new InMemoryWeeklyPenaltyStore();
  const penaltyStore = new InMemoryPenaltyStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    now: () => clock,
    contractStore,
    cycleContractStore: new InMemoryCycleContractStore(),
    faultStore,
    weeklyPenaltyStore,
    penaltyStore,
    readContractSettings: async () => ({
      thresholds: [...signing.thresholds],
      weeklyCapVnd: signing.weeklyCapVnd,
      unlock: { date: "2027-03-31" },
    }),
    readWeeklyPenaltySettings: async () => {
      if (identity === "unavailable") throw new Error("identity unavailable");
      return identity;
    },
  });
  const post = async (url: string, payload: object) => {
    const res = await app.inject({ method: "POST", url, headers: { "x-user-id": USER }, payload });
    expect(res.statusCode).toBe(200);
  };
  const event = (type: string, payload: object) =>
    ({
      id: `evt-${type}-${JSON.stringify(payload)}`,
      type,
      userId: USER,
      occurredAt: clock.toISOString(),
      schemaVersion: 1,
      payload,
    }) as unknown as EventEnvelope;

  for (const [i, step] of steps.entries()) {
    if ("open" in step) {
      await post(
        "/events/cycle-opened",
        event("cycle.opened", { cycleId: step.open, sequence: i + 1, firstDay: step.firstDay }),
      );
    } else if ("sign" in step) {
      clock = new Date(step.at);
      signing = step.values;
      await post("/contracts/sign", { cycleId: step.sign });
    } else {
      // What `POST /contracts/sign` stored before it recorded the real values.
      contractStore.save(USER, {
        id: "33333333-3333-4333-8333-333333333333",
        cycleId: step.legacy,
        version: 1,
        signedAt: "2026-11-16T01:00:00.000Z",
        summary: stubContractSummary(),
      });
    }
  }
  faultStore.insertOnce(USER, faultOfSevenPoints(), { id: "a-1", faultId: "f" } as never);
  identity = current;
  clock = new Date("2026-12-14T00:05:00.000Z");
  const setClock = (at: string) => (clock = new Date(at));
  return { app, post, event, contractStore, weeklyPenaltyStore, penaltyStore, setClock };
}

describe("penalties of a signed cycle follow the signed tiers and cap", () => {
  it.each(rows)("weekly penalty: $name", async ({ steps, current, expected, pricedBy }) => {
    const { post, event, contractStore, weeklyPenaltyStore, penaltyStore } = await run(
      steps,
      current,
    );
    await post(
      "/events/week-closed",
      event("week.closed", { weekId: WEEK, firstDay: WEEK_FIRST_DAY, weekIndexInCycle: 1 }),
    );
    expect(weeklyPenaltyStore.find(USER, WEEK)).toMatchObject(expected);

    // The entry and its audit record name the contract that priced the week.
    if (pricedBy === undefined || expected.issuedVnd === 0) return;
    const contractId = pricedBy ? contractStore.findSigned(USER, pricedBy)!.id : null;
    const entries = penaltyStore.list(USER);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.contractId).toBe(contractId);
    const audits = penaltyStore.audit(USER);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detail).toMatchObject({ contractId });
  });

  it("shows the running week's tier from the signed values", async () => {
    const { app, setClock } = await run([openCycle1, signCycle1], LOOSER);
    setClock("2026-12-11T00:00:00.000Z");
    const res = await app.inject({
      method: "GET",
      url: "/faults/summary",
      headers: { "x-user-id": USER },
    });
    expect(res.json().data).toMatchObject({
      tierReached: { points: 6, amountVnd: 20_000 },
      scaleMax: 12,
    });
  });
});
