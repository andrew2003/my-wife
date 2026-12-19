import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryContractStore, stubContractSummary, type SignedTerms } from "../src/contract";
import { InMemoryCycleContractStore } from "../src/cycle-contract";
import { InMemoryPenaltyStore } from "../src/penalty";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE1 = "22222222-2222-4222-8222-222222222222";
const CYCLE2 = "33333333-3333-4333-8333-333333333333";
const C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const SIGNED1 = "2026-11-01T03:00:00.000Z";
// The first cycle runs from 2026-11-02 for four weeks: it ends at 2026-11-29T17:00Z (UTC+7).
const SIGNED2 = "2026-11-28T03:00:00.000Z";
const NOW = "2026-12-10T03:00:00.000Z";

const terms = (withdrawalExtraPercent: number): SignedTerms => ({
  cycleWeeks: 4,
  needMode: "warn_only",
  overspendPercent: 100,
  wantDeductionOrder: [],
  withdrawalExtraPercent,
  cleanStreakDays: 7,
  unlockAmountVnd: 0,
});

const withdrawal = (occurredAt: string): EventEnvelope =>
  ({
    id: "55555555-5555-4555-8555-555555555555",
    type: "penalty_savings.withdrawal_detected",
    userId: USER,
    occurredAt,
    schemaVersion: 1,
    payload: {
      bankAccountId: "66666666-6666-4666-8666-666666666666",
      amountVnd: 1_000_000,
      transactionId: "77777777-7777-4777-8777-777777777777",
      detectedBy: "receipt",
    },
  }) as EventEnvelope;

type Opened = { cycleId: string; sequence: number; firstDay: string };
const FIRST: Opened = { cycleId: CYCLE1, sequence: 1, firstDay: "2026-11-02" };
const SECOND: Opened = { cycleId: CYCLE2, sequence: 2, firstDay: "2026-11-30" };

function setup(input: {
  signed: [string, string, string, number][];
  opened?: Opened[];
  now?: string;
}) {
  const contractStore = new InMemoryContractStore();
  const cycleContractStore = new InMemoryCycleContractStore();
  const penaltyStore = new InMemoryPenaltyStore();
  for (const [id, cycleId, signedAt, extra] of input.signed) {
    contractStore.save(
      USER,
      { id, cycleId, version: 1, signedAt, summary: stubContractSummary() },
      terms(extra),
    );
  }
  for (const c of input.opened ?? []) cycleContractStore.save(USER, c);
  const app = createApp(config, {
    contractStore,
    cycleContractStore,
    penaltyStore,
    now: () => new Date(input.now ?? NOW),
  });
  const deliver = (occurredAt: string) =>
    app.inject({
      method: "POST",
      url: "/events/penalty-savings-withdrawal",
      payload: withdrawal(occurredAt),
    });
  const open = (c: Opened) =>
    app.inject({
      method: "POST",
      url: "/events/cycle-opened",
      payload: {
        id: `opened-${c.sequence}`,
        type: "cycle.opened",
        userId: USER,
        occurredAt: NOW,
        schemaVersion: 1,
        payload: c,
      },
    });
  return { deliver, open, penaltyStore };
}

const first: [string, string, string, number] = [C1, CYCLE1, SIGNED1, 30];
const second: [string, string, string, number] = [C2, CYCLE2, SIGNED2, 50];

describe("a withdrawal after signing, before the signed cycle is opened", () => {
  it.each([
    {
      name: "first contract, no cycle opened yet",
      signed: [first],
      opened: [],
      at: "2026-11-01T04:00:00.000Z",
      expected: { amountVnd: 1_300_000, contractId: C1 },
    },
    {
      name: "at the signing instant",
      signed: [first],
      opened: [],
      at: SIGNED1,
      expected: { amountVnd: 1_300_000, contractId: C1 },
    },
    {
      name: "first delivered after the cycle opened on a later day",
      signed: [first],
      opened: [{ ...FIRST, firstDay: "2026-11-09" }],
      at: "2026-11-01T04:00:00.000Z",
      expected: { amountVnd: 1_300_000, contractId: C1 },
    },
    {
      name: "previous cycle over, next one signed and not opened",
      signed: [first, second],
      opened: [FIRST],
      at: "2026-12-01T02:00:00.000Z",
      expected: { amountVnd: 1_500_000, contractId: C2 },
    },
    {
      name: "previous cycle over, first delivered after the next one opened later",
      signed: [first, second],
      opened: [FIRST, { ...SECOND, firstDay: "2026-12-07" }],
      at: "2026-12-01T02:00:00.000Z",
      expected: { amountVnd: 1_500_000, contractId: C2 },
    },
    {
      name: "next contract signed while the previous cycle still runs",
      signed: [first, second],
      opened: [FIRST],
      at: "2026-11-29T02:00:00.000Z",
      expected: { amountVnd: 1_300_000, contractId: C1 },
    },
    {
      // Unchanged: no newer contract, so the ended cycle's contract id and current settings.
      name: "previous cycle over, next contract signed only afterwards",
      signed: [first, [C2, CYCLE2, "2026-12-05T03:00:00.000Z", 50] as typeof second],
      opened: [FIRST],
      at: "2026-12-01T02:00:00.000Z",
      expected: { amountVnd: 1_200_000, contractId: C1 },
    },
    {
      // The newest signature belongs to an earlier started cycle, not to a cycle still to come.
      name: "a later cycle opened unsigned and is over",
      signed: [first],
      opened: [FIRST, SECOND],
      at: "2027-01-05T02:00:00.000Z",
      now: "2027-01-10T03:00:00.000Z",
      expected: { amountVnd: 1_200_000, contractId: null },
    },
  ])("$name", async ({ signed, opened, at, now, expected }) => {
    const t = setup({ signed, opened, now });
    const res = await t.deliver(at);
    expect(res.json().data).toMatchObject({ status: "due", amountVnd: expected.amountVnd });
    expect(t.penaltyStore.list(USER)).toMatchObject([expected]);
  });

  it("is not penalised twice when redelivered after the cycle opened", async () => {
    const t = setup({ signed: [first] });
    await t.deliver("2026-11-01T04:00:00.000Z");
    await t.open(FIRST);
    const again = await t.deliver("2026-11-01T04:00:00.000Z");
    expect(again.json().data).toMatchObject({ amountVnd: 1_300_000, duplicate: true });
    expect(t.penaltyStore.list(USER)).toHaveLength(1);
  });

  it("stays unpenalised when made before signing, before and after the cycle opened", async () => {
    const t = setup({ signed: [first] });
    const early = "2026-11-01T02:59:59.000Z";
    expect((await t.deliver(early)).json().data).toMatchObject({ status: "none" });
    await t.open(FIRST);
    expect((await t.deliver(early)).json().data).toMatchObject({ status: "none" });
    expect(t.penaltyStore.list(USER)).toHaveLength(0);
  });
});
