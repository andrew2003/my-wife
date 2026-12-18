import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryPenaltyStore, createPenaltyService } from "../src/penalty";
import { InMemoryPenaltyDebtStore } from "../src/penalty-source";
import { InMemoryTrialStore } from "../src/trial";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const CAT = "55555555-5555-4555-8555-555555555555";
const TRIAL_END = "2026-11-20T00:00:00.000Z";
const AFTER_TRIAL = new Date("2026-11-27T03:00:00.000Z");

function overspend(occurredAt: string): EventEnvelope {
  return {
    id: "evt-1",
    type: "overspend.detected",
    userId: USER,
    occurredAt,
    schemaVersion: 1,
    payload: {
      cycleId: CYCLE,
      weekIndex: 1,
      categoryId: CAT,
      priority: "want",
      weeklyLimitVnd: 200_000,
      spentVnd: 300_000,
      excessVnd: 100_000,
    },
  } as EventEnvelope;
}

function setup() {
  const trialStore = new InMemoryTrialStore();
  trialStore.create({
    userId: USER,
    settings: {} as never,
    startedAt: "2026-11-06T00:00:00.000Z",
    endsAt: TRIAL_END,
    state: "ended",
    startedPublished: true,
    endedPublished: true,
    settledPublished: false,
  });
  const asked: Date[] = [];
  const store = new InMemoryPenaltyStore();
  let n = 0;
  const service = createPenaltyService({
    store,
    trialStore,
    debtStore: new InMemoryPenaltyDebtStore(),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    publish: () => undefined,
    readWantList: async () => [],
    readSettings: async () => ({ needMode: "penalize", overspendPercent: 100 }),
    currentContractId: async () => "contract-now",
    contractIdAt: async (_u, at) => {
      asked.push(at);
      return at.getTime() < Date.parse(TRIAL_END) ? "contract-then" : "contract-now";
    },
  });
  return { store, service, asked };
}

describe("penalty status and contract follow the time of the fact", () => {
  it.each([
    ["overspend inside the trial, processed after it", "2026-11-18T10:00:00.000Z", "suspended"],
    ["overspend after the trial", "2026-11-22T10:00:00.000Z", "due"],
  ])("%s", async (_name, occurredAt, status) => {
    const t = setup();
    const r = await t.service.onOverspendDetected(overspend(occurredAt), AFTER_TRIAL);
    expect(r.status).toBe(status);
    expect(t.store.list(USER)[0]?.status).toBe(status);
  });

  it("monitoring fact from inside the trial is suspended and carries the contract of that time", async () => {
    const t = setup();
    const r = await t.service.issueMonitoring(
      USER,
      {
        sourceKey: "monitoring:w1",
        amountVnd: 50_000,
        transferCode: "MW-PH-MON-1",
        detail: {},
        factAt: "2026-11-18T10:00:00.000Z",
      },
      AFTER_TRIAL,
    );
    expect(r.status).toBe("suspended");
    expect(t.store.list(USER)[0]).toMatchObject({
      status: "suspended",
      contractId: "contract-then",
    });
  });

  it("monitoring fact after the trial is due with the current contract", async () => {
    const t = setup();
    const r = await t.service.issueMonitoring(
      USER,
      {
        sourceKey: "monitoring:w2",
        amountVnd: 50_000,
        transferCode: "MW-PH-MON-2",
        detail: {},
        factAt: "2026-11-23T10:00:00.000Z",
      },
      AFTER_TRIAL,
    );
    expect(r.status).toBe("due");
    expect(t.store.list(USER)[0]?.contractId).toBe("contract-now");
  });

  it("a fact time in the future is capped at processing time", async () => {
    const t = setup();
    await t.service.issueMonitoring(
      USER,
      {
        sourceKey: "m3",
        amountVnd: 1,
        transferCode: "c",
        detail: {},
        factAt: "2027-01-01T00:00:00.000Z",
      },
      AFTER_TRIAL,
    );
    expect(t.asked[0]).toEqual(AFTER_TRIAL);
  });
});
