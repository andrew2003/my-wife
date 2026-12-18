import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryContractStore } from "../src/contract";
import { InMemoryCycleContractStore, createCycleContractService } from "../src/cycle-contract";
import { InMemoryPenaltyStore, createPenaltyService } from "../src/penalty";
import { InMemoryTrialStore } from "../src/trial";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "66666666-6666-4666-8666-666666666666";
const TX = "77777777-7777-4777-8777-777777777777";
const SIGNED_AT = "2026-11-10T00:00:00.000Z";
const PROCESSED = new Date("2026-12-01T00:00:00.000Z");

const withdrawal = (occurredAt: string): EventEnvelope =>
  ({
    id: "evt-w1",
    type: "penalty_savings.withdrawal_detected",
    userId: USER,
    occurredAt,
    schemaVersion: 1,
    payload: {
      bankAccountId: ACCOUNT,
      amountVnd: 1_000_000,
      transactionId: TX,
      detectedBy: "receipt",
    },
  }) as EventEnvelope;

function setup(firstSignedAt: string | undefined) {
  const store = new InMemoryPenaltyStore();
  const service = createPenaltyService({
    store,
    trialStore: new InMemoryTrialStore(),
    firstSignedAt: async () => (firstSignedAt ? new Date(firstSignedAt) : undefined),
  });
  return { store, service };
}

describe("withdrawal before the first signed contract", () => {
  const cases: [string, string | undefined, string, "none" | "due"][] = [
    ["before the first signature", SIGNED_AT, "2026-11-09T23:59:59.000Z", "none"],
    ["at the signing instant", SIGNED_AT, SIGNED_AT, "due"],
    ["after the first signature", SIGNED_AT, "2026-11-20T00:00:00.000Z", "due"],
    ["no contract signed yet", undefined, "2026-11-20T00:00:00.000Z", "none"],
  ];
  it.each(cases)("%s", async (_n, signed, occurredAt, status) => {
    const t = setup(signed);
    const r = await t.service.onWithdrawalDetected(withdrawal(occurredAt), PROCESSED);
    expect(r.status).toBe(status);
    expect(t.store.list(USER)).toHaveLength(status === "none" ? 0 : 1);
  });

  it("stays waived on redelivery, however late", async () => {
    const t = setup(SIGNED_AT);
    const e = withdrawal("2026-11-01T00:00:00.000Z");
    await t.service.onWithdrawalDetected(e, PROCESSED);
    const again = await t.service.onWithdrawalDetected(e, new Date("2027-03-01T00:00:00.000Z"));
    expect(again.status).toBe("none");
    expect(t.store.list(USER)).toHaveLength(0);
  });
});

describe("firstSignedAt", () => {
  it("is the earliest signing instant across cycles", async () => {
    const contracts = new InMemoryContractStore();
    const cycles = new InMemoryCycleContractStore();
    const svc = createCycleContractService({
      store: cycles,
      contracts,
      readSettings: () => ({ cycleWeeks: 4, timeZone: "Asia/Ho_Chi_Minh" }),
    });
    expect(await svc.firstSignedAt(USER)).toBeUndefined();
    await svc.onCycleOpened(USER, { cycleId: CYCLE, firstDay: "2026-11-01" });
    await svc.onCycleOpened(USER, { cycleId: "c2", firstDay: "2026-11-29" });
    expect(await svc.firstSignedAt(USER)).toBeUndefined();
    const summary = {
      budgetRules: {},
      supervisionWindows: [],
      thresholds: [],
      weeklyCapVnd: 0,
      commitRoutines: [],
      penaltySavingsUnlock: { kind: "goal" as const, value: "x" },
    };
    await contracts.save(USER, {
      id: "k2",
      cycleId: "c2",
      version: 1,
      signedAt: "2026-11-30T00:00:00.000Z",
      summary,
    });
    await contracts.save(USER, {
      id: "k1",
      cycleId: CYCLE,
      version: 1,
      signedAt: SIGNED_AT,
      summary,
    });
    expect((await svc.firstSignedAt(USER))?.toISOString()).toBe(SIGNED_AT);
  });
});
