import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryContractStore, stubContractSummary, type SignedTerms } from "../src/contract";
import { InMemoryCycleContractStore, createCycleContractService } from "../src/cycle-contract";
import { InMemoryFaultStore, type FaultLedgerEntry } from "../src/fault";
import { InMemoryPenaltyStore } from "../src/penalty";
import { InMemoryWeeklyPenaltyStore, weekWindow } from "../src/weekly-fault-penalty";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE1 = "22222222-2222-4222-8222-222222222221";
const CYCLE2 = "22222222-2222-4222-8222-222222222222";
const C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const WEEK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";

type Signed = {
  id: string;
  cycleId: string;
  signedAt: string;
  amountVnd: number;
  placeholder?: boolean;
};

/** Cycle 1 is signed on Sunday of the week of 10-26, cycle 2 on Saturday of the week of 11-23. */
const first: Signed = {
  id: C1,
  cycleId: CYCLE1,
  signedAt: "2026-11-01T03:00:00.000Z",
  amountVnd: 20_000,
};
const second: Signed = {
  id: C2,
  cycleId: CYCLE2,
  signedAt: "2026-11-28T03:00:00.000Z",
  amountVnd: 30_000,
};

/** The amount of the single tier in the current settings, when nothing signed applies. */
const CURRENT_VND = 5_000;

type Opened = { cycleId: string; firstDay: string };
/** Four weeks from 11-02: cycle 1 is over from 11-30. */
const open1: Opened = { cycleId: CYCLE1, firstDay: "2026-11-02" };
const open2 = (firstDay: string): Opened => ({ cycleId: CYCLE2, firstDay });

const terms = (amountVnd: number): SignedTerms => ({
  cycleWeeks: 4,
  needMode: "penalize",
  overspendPercent: 100,
  wantDeductionOrder: [],
  withdrawalExtraPercent: 0,
  cleanStreakDays: 7,
  unlockAmountVnd: amountVnd,
});

const rows: {
  name: string;
  signed: Signed[];
  opened: Opened[];
  week: string;
  /** Contract pricing the weekly penalty; null when the current settings do. */
  penalty: Signed | null;
  /** Contract whose stored terms the week is judged with. */
  terms: Signed | null;
}[] = [
  {
    name: "a week that ended before the signing",
    signed: [first],
    opened: [],
    week: "2026-10-19",
    penalty: null,
    terms: null,
  },
  {
    name: "the week of the signing, no cycle opened yet",
    signed: [first],
    opened: [],
    week: "2026-10-26",
    penalty: first,
    terms: first,
  },
  {
    name: "a later week, no cycle opened yet",
    signed: [first],
    opened: [],
    week: "2026-11-09",
    penalty: first,
    terms: first,
  },
  {
    name: "a week before the first opening, computed after the cycle opened",
    signed: [first],
    opened: [{ cycleId: CYCLE1, firstDay: "2026-11-16" }],
    week: "2026-11-02",
    penalty: first,
    terms: first,
  },
  {
    name: "during an opened cycle with the next contract signed",
    signed: [first, second],
    opened: [open1],
    week: "2026-11-23",
    penalty: first,
    terms: first,
  },
  {
    name: "during an opened cycle with a contract whose cycle never opens",
    signed: [first, { ...second, signedAt: "2026-11-10T03:00:00.000Z" }],
    opened: [open1],
    week: "2026-11-16",
    penalty: first,
    terms: first,
  },
  {
    name: "between cycles with the next contract signed",
    signed: [first, second],
    opened: [open1],
    week: "2026-11-30",
    penalty: second,
    terms: second,
  },
  {
    name: "between cycles with the next contract signed during the week",
    signed: [first, { ...second, signedAt: "2026-12-05T03:00:00.000Z" }],
    opened: [open1],
    week: "2026-11-30",
    penalty: second,
    terms: second,
  },
  {
    name: "between cycles, the next cycle opening inside the week",
    signed: [first, second],
    opened: [open1, open2("2026-12-02")],
    week: "2026-11-30",
    penalty: second,
    terms: second,
  },
  {
    name: "between cycles, computed after the next cycle opened later",
    signed: [first, second],
    opened: [open1, open2("2026-12-07")],
    week: "2026-11-30",
    penalty: second,
    terms: second,
  },
  {
    name: "between cycles, the next contract signed after the week ended",
    signed: [first, { ...second, signedAt: "2026-12-07T00:00:00.000Z" }],
    opened: [open1],
    week: "2026-11-30",
    penalty: first,
    terms: null,
  },
  {
    name: "between cycles with no next contract",
    signed: [first],
    opened: [open1],
    week: "2026-11-30",
    penalty: first,
    terms: null,
  },
  {
    name: "a started cycle left unsigned keeps the previous tiers",
    signed: [first],
    opened: [open1, open2("2026-11-30")],
    week: "2026-11-30",
    penalty: first,
    terms: null,
  },
  {
    name: "a next contract holding placeholders keeps the previous tiers",
    signed: [first, { ...second, placeholder: true }],
    opened: [open1],
    week: "2026-11-30",
    penalty: first,
    terms: second,
  },
];

const fault = (week: string): FaultLedgerEntry => ({
  id: "f0000000-0000-4000-8000-000000000001",
  type: "no_face",
  occurredAt: `${week}T03:00:00.000Z`,
  signalRef: "sig-1",
  reasonRef: null,
  weightSnapshot: 7,
  points: 7,
  status: "final",
  outcome: "kept",
  faultDeadline: `${week}T04:00:00.000Z`,
  waiver: null,
  systemCause: null,
  honestReason: false,
});

function setup(signed: Signed[], opened: Opened[]) {
  const contracts = new InMemoryContractStore();
  const cycles = new InMemoryCycleContractStore();
  for (const s of signed) {
    const summary = s.placeholder
      ? stubContractSummary()
      : {
          ...stubContractSummary(),
          thresholds: [{ points: 6, amountVnd: s.amountVnd }],
          weeklyCapVnd: 100_000,
        };
    contracts.save(
      USER,
      { id: s.id, cycleId: s.cycleId, version: 1, signedAt: s.signedAt, summary },
      terms(s.amountVnd),
    );
  }
  for (const c of opened) cycles.save(USER, c);
  return { contracts, cycles };
}

describe("signed terms of a week outside opened cycles", () => {
  it.each(rows)("weekly penalty: $name", async (row) => {
    const stores = setup(row.signed, row.opened);
    const faultStore = new InMemoryFaultStore();
    const weeklyPenaltyStore = new InMemoryWeeklyPenaltyStore();
    const penaltyStore = new InMemoryPenaltyStore();
    faultStore.insertOnce(USER, fault(row.week), { id: "a-1", faultId: "f" } as never);
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      now: () => new Date("2026-12-19T00:00:00.000Z"),
      contractStore: stores.contracts,
      cycleContractStore: stores.cycles,
      faultStore,
      weeklyPenaltyStore,
      penaltyStore,
      readWeeklyPenaltySettings: async () => ({
        thresholds: [{ points: 1, amountVnd: CURRENT_VND }],
        weeklyCapVnd: 100_000,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/events/week-closed",
      payload: {
        id: "evt-week",
        type: "week.closed",
        userId: USER,
        occurredAt: "2026-12-19T00:00:00.000Z",
        schemaVersion: 1,
        payload: { weekId: WEEK, firstDay: row.week, weekIndexInCycle: 1 },
      } as unknown as EventEnvelope,
    });
    expect(res.statusCode).toBe(200);

    const amountVnd = row.penalty?.amountVnd ?? CURRENT_VND;
    expect(weeklyPenaltyStore.find(USER, WEEK)).toMatchObject({ issuedVnd: amountVnd });
    expect(weeklyPenaltyStore.find(USER, WEEK)!.contractId).toBe(row.penalty?.id);
    expect(penaltyStore.list(USER)).toMatchObject([{ amountVnd }]);
    if (row.penalty) {
      expect(penaltyStore.list(USER)[0]!.contractId).toBe(row.penalty.id);
      expect(penaltyStore.audit(USER)[0]!.detail).toMatchObject({ contractId: row.penalty.id });
    }
  });

  it.each(rows)("stored terms: $name", async (row) => {
    const stores = setup(row.signed, row.opened);
    const service = createCycleContractService({
      store: stores.cycles,
      contracts: stores.contracts,
      readSettings: () => ({ cycleWeeks: 4, timeZone: "Asia/Ho_Chi_Minh" }),
    });
    const got = await service.signedTermsOfWeek(USER, {
      firstDay: row.week,
      end: weekWindow(row.week).to,
    });
    expect(got?.unlockAmountVnd).toBe(row.terms?.amountVnd);
  });
});
