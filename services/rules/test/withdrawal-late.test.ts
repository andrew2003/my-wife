import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryContractStore, stubContractSummary } from "../src/contract";
import { InMemoryCycleContractStore } from "../src/cycle-contract";
import { InMemoryPenaltyStore } from "../src/penalty";
import { InMemoryTrialStore } from "../src/trial";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const FIRST = { cycleId: "22222222-2222-4222-8222-222222222222", firstDay: "2026-11-02" };
const SECOND = { cycleId: "33333333-3333-4333-8333-333333333333", firstDay: "2026-11-30" };
const C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

// The user signs on Sunday 2026-11-01; the trial runs until 2026-11-16 (local midnight, UTC+7).
const SIGNED_AT = "2026-11-01T03:00:00.000Z";
const TRIAL_END = "2026-11-15T17:00:00.000Z";

const withdrawal = (occurredAt: string): EventEnvelope =>
  ({
    id: "55555555-5555-4555-8555-555555555555",
    type: "penalty_savings.withdrawal_detected",
    userId: USER,
    occurredAt,
    schemaVersion: 1,
    payload: {
      bankAccountId: "66666666-6666-4666-8666-666666666666",
      amountVnd: 500_000,
      transactionId: "77777777-7777-4777-8777-777777777777",
      detectedBy: "receipt",
    },
  }) as EventEnvelope;

function setup(
  now: string,
  opts: { trialState?: "active" | "settled"; secondSignedAt?: string } = {},
) {
  const contractStore = new InMemoryContractStore();
  const cycleContractStore = new InMemoryCycleContractStore();
  const trialStore = new InMemoryTrialStore();
  const penaltyStore = new InMemoryPenaltyStore();
  const published: EventEnvelope[] = [];
  const contract = (id: string, cycleId: string, signedAt: string) =>
    contractStore.save(USER, {
      id,
      cycleId,
      version: 1,
      signedAt,
      summary: stubContractSummary(),
    });
  contract(C1, FIRST.cycleId, SIGNED_AT);
  contract(C2, SECOND.cycleId, opts.secondSignedAt ?? "2026-11-28T03:00:00.000Z");
  cycleContractStore.save(USER, FIRST);
  cycleContractStore.save(USER, SECOND);
  const settled = opts.trialState === "settled";
  trialStore.create({
    userId: USER,
    settings: { weeks: 2, installmentsK: 2 },
    signedAt: SIGNED_AT,
    startedAt: "2026-11-01T17:00:00.000Z",
    endsAt: TRIAL_END,
    state: opts.trialState ?? "active",
    startedPublished: true,
    endedPublished: settled,
    settledPublished: settled,
  });
  const app = createApp(config, {
    contractStore,
    cycleContractStore,
    trialStore,
    penaltyStore,
    publish: (e) => void published.push(e),
    now: () => new Date(now),
  });
  const deliver = (event: EventEnvelope) =>
    app.inject({ method: "POST", url: "/events/penalty-savings-withdrawal", payload: event });
  return { app, deliver, penaltyStore, published };
}

describe("a late withdrawal penalty is dated by the time of the withdrawal", () => {
  it.each([
    {
      name: "made in the trial, delivered after it ended and in a later cycle",
      at: "2026-11-10T02:00:00.000Z",
      status: "suspended",
      contractId: C1,
    },
    {
      name: "made between signing and the first cycle day",
      at: "2026-11-01T04:00:00.000Z",
      status: "suspended",
      contractId: C1,
    },
    {
      name: "made just before the trial ended",
      at: "2026-11-15T16:59:59.000Z",
      status: "suspended",
      contractId: C1,
    },
    {
      name: "made at the instant the trial ended",
      at: TRIAL_END,
      status: "due",
      contractId: C1,
    },
    {
      name: "made just before the next cycle (local time)",
      at: "2026-11-29T16:59:59.000Z",
      status: "due",
      contractId: C1,
    },
    {
      name: "made when the next cycle had started",
      at: "2026-11-29T17:00:00.000Z",
      status: "due",
      contractId: C2,
    },
    {
      name: "made in a started cycle whose contract was signed only afterwards",
      at: "2026-12-01T02:00:00.000Z",
      secondSignedAt: "2026-12-03T02:00:00.000Z",
      status: "due",
      contractId: null,
    },
  ])("$name", async ({ at, status, contractId, secondSignedAt }) => {
    const t = setup("2026-12-10T03:00:00.000Z", { secondSignedAt });
    const res = await t.deliver(withdrawal(at));
    expect(res.json().data).toMatchObject({ status, amountVnd: 600_000 });
    expect(t.penaltyStore.list(USER)[0]).toMatchObject({
      status,
      contractId,
      // Seven days (the default due window) after processing: the user gets the full window.
      dueDate: "2026-12-17T03:00:00.000Z",
    });
    await t.app.close();
  });

  it("is not penalised when made before the first signed contract, however late", async () => {
    const t = setup("2026-12-10T03:00:00.000Z");
    const res = await t.deliver(withdrawal("2026-10-20T02:00:00.000Z"));
    expect(res.json().data).toMatchObject({ status: "none", amountVnd: 0 });
    expect(t.penaltyStore.list(USER)).toHaveLength(0);
    expect(t.published).toEqual([]);
    await t.app.close();
  });

  it("is settled by the next trial job run when the trial was already settled", async () => {
    const t = setup("2026-12-10T03:00:00.000Z", { trialState: "settled" });
    await t.deliver(withdrawal("2026-11-10T02:00:00.000Z"));
    expect(t.published.map((e) => e.type)).toEqual(["penalty.suspended"]);
    await t.app.runTrialJob!(new Date("2026-12-10T04:00:00.000Z"));
    expect(t.published.map((e) => e.type)).toEqual(["penalty.suspended", "penalty.issued"]);
    // Two installments a week apart: the entry stays payable until the last one.
    expect(t.penaltyStore.list(USER)[0]).toMatchObject({
      status: "due",
      dueDate: "2026-12-17T04:00:00.000Z",
      contractId: C1,
    });
    await t.app.close();
  });

  it("never dates an entry after the time it is processed", async () => {
    const t = setup("2026-12-10T03:00:00.000Z");
    await t.deliver(withdrawal("2027-03-01T00:00:00.000Z"));
    expect(t.penaltyStore.list(USER)[0]).toMatchObject({
      status: "due",
      dueDate: "2026-12-17T03:00:00.000Z",
      contractId: C2,
    });
    await t.app.close();
  });
});
