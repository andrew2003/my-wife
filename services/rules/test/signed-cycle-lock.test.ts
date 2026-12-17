import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { decideCommitmentEdit, isRewardPenaltyKey } from "../src/signed-cycle-lock";
import { createRuleChangeService, InMemoryRuleChangeStore } from "../src/rule-change";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const TZ = "Asia/Ho_Chi_Minh";
// Wednesday 2026-11-04 10:00 local; the next Monday starts 2026-11-08T17:00Z.
const WED = new Date("2026-11-04T03:00:00.000Z");
const NEXT_WEEK = "2026-11-08T17:00:00.000Z";
const CYCLE_END = "2026-11-29T17:00:00.000Z";

const base = {
  scope: "next_week" as const,
  timeZone: TZ,
  weekStartDay: "monday" as const,
  cycleEndsAt: CYCLE_END,
};

describe("rewards and penalties of a signed cycle are locked", () => {
  const rows = [
    {
      key: "fault.thresholds",
      from: [{ points: 6, amountVnd: 20000 }],
      to: [{ points: 6, amountVnd: 30000 }],
      what: "tier tightened",
    },
    {
      key: "fault.thresholds",
      from: [{ points: 6, amountVnd: 20000 }],
      to: [{ points: 6, amountVnd: 10000 }],
      what: "tier loosened",
    },
    { key: "penalty.weekly_cap_vnd", from: 100000, to: 200000, what: "cap raised" },
    { key: "penalty.weekly_cap_vnd", from: 200000, to: 100000, what: "cap lowered" },
    {
      key: "penalty.want_deduction_order",
      from: ["a", "b"],
      to: ["b", "a"],
      what: "deduction order",
    },
    { key: "reward.unlock_amount_vnd", from: 50000, to: 80000, what: "reward amount" },
    { key: "reward.clean_streak_days", from: 7, to: 5, what: "reward streak" },
  ];
  it.each(rows)("$what is refused and offered for the next cycle", ({ key, from, to }) => {
    expect(isRewardPenaltyKey(key)).toBe(true);
    expect(decideCommitmentEdit({ ...base, key, from, to, signedCycle: true }, WED)).toEqual({
      outcome: "refused",
      reason: "signed_cycle_locked",
      offeredFor: "next_cycle",
      effectiveFrom: CYCLE_END,
    });
  });
  it("is allowed while the cycle is not signed", () => {
    const d = decideCommitmentEdit(
      { ...base, key: "penalty.weekly_cap_vnd", from: 100000, to: 200000, signedCycle: false },
      WED,
    );
    expect(d).toMatchObject({ outcome: "accepted", direction: "tightening" });
  });
  it("other keys are not locked", () => {
    expect(isRewardPenaltyKey("monitor.supervision_level")).toBe(false);
  });
});

describe("effective date of an accepted change", () => {
  const rows = [
    {
      name: "loosening on Wednesday waits for next week start",
      key: "monitor.supervision_level",
      from: "full",
      to: "no_camera",
      signed: false,
      cycleEndsAt: undefined,
      expected: NEXT_WEEK,
    },
    {
      name: "tightening is immediate",
      key: "monitor.supervision_level",
      from: "no_camera",
      to: "full",
      signed: true,
      cycleEndsAt: CYCLE_END,
      expected: WED.toISOString(),
    },
    {
      name: "routine loosening uses next week even in a signed cycle",
      key: "routine.wake.level",
      from: "commit",
      to: "remind",
      signed: true,
      cycleEndsAt: CYCLE_END,
      expected: NEXT_WEEK,
    },
  ];
  it.each(rows)("$name", ({ key, from, to, signed, cycleEndsAt, expected }) => {
    const d = decideCommitmentEdit(
      { ...base, scope: "next_cycle", key, from, to, signedCycle: signed, cycleEndsAt },
      WED,
    );
    expect(d).toMatchObject({ outcome: "accepted", effectiveFrom: expected });
  });
});

describe("rule change service submit", () => {
  function setup(signed: boolean) {
    const events: EventEnvelope[] = [];
    const store = new InMemoryRuleChangeStore();
    const service = createRuleChangeService({
      store,
      publish: (e) => void events.push(e),
      readSettings: () => ({}),
      signedCycle: () => ({ signed, cycleEndsAt: signed ? CYCLE_END : undefined }),
    });
    return { service, store, events };
  }
  it("a refused edit is stored as offered for the next cycle and emits no rule.changed", async () => {
    const { service, store, events } = setup(true);
    const res = await service.submit(
      USER,
      { key: "penalty.weekly_cap_vnd", from: 100000, to: 200000 },
      WED,
    );
    expect(res).toMatchObject({
      outcome: "refused",
      offeredFor: "next_cycle",
      effectiveFrom: CYCLE_END,
    });
    expect(store.list(USER)).toHaveLength(1);
    expect(store.list(USER)[0]).toMatchObject({
      outcome: "offered_next_cycle",
      effectiveFrom: CYCLE_END,
    });
    expect(events).toHaveLength(0);
  });
  it("an accepted edit is applied and published", async () => {
    const { service, events } = setup(true);
    const res = await service.submit(
      USER,
      { key: "routine.wake.level", from: "commit", to: "remind" },
      WED,
    );
    expect(res).toMatchObject({ outcome: "accepted", record: { effectiveFrom: NEXT_WEEK } });
    expect(events).toHaveLength(1);
  });
});

describe("the contract id is attached to the cycle and to every penalty entry", () => {
  const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
  it("status carries the contract id and a withdrawal penalty carries it too", async () => {
    const app = createApp(config, { now: () => new Date("2026-11-03T01:00:00.000Z") });
    await app.inject({
      method: "POST",
      url: "/events/cycle-opened",
      payload: {
        id: "44444444-4444-4444-8444-444444444444",
        type: "cycle.opened",
        userId: USER,
        occurredAt: "2026-11-02T00:00:00.000Z",
        schemaVersion: 1,
        payload: { cycleId: CYCLE, sequence: 1, firstDay: "2026-11-02" },
      },
    });
    const headers = { "x-user-id": USER };
    const before = await app.inject({ method: "GET", url: "/contracts/status", headers });
    expect(before.json().data.contractId).toBeNull();
    const signed = await app.inject({
      method: "POST",
      url: "/contracts/sign",
      headers,
      payload: { cycleId: CYCLE },
    });
    const id = signed.json().data.contract.id;
    const after = await app.inject({ method: "GET", url: "/contracts/status", headers });
    expect(after.json().data.contractId).toBe(id);
    await app.inject({
      method: "POST",
      url: "/events/penalty-savings-withdrawal",
      payload: {
        id: "55555555-5555-4555-8555-555555555555",
        type: "penalty_savings.withdrawal_detected",
        userId: USER,
        // The signing instant: a withdrawal from before it has no contract (MW-416).
        occurredAt: "2026-11-03T01:00:00.000Z",
        schemaVersion: 1,
        payload: {
          bankAccountId: "66666666-6666-4666-8666-666666666666",
          amountVnd: 100000,
          transactionId: null,
          detectedBy: "balance_reconciliation",
        },
      },
    });
    const list = await app.inject({ method: "GET", url: "/penalties", headers });
    const penalties = list.json().data.penalties as { contractId: string | null }[];
    expect(penalties.length).toBeGreaterThan(0);
    expect(penalties.every((p) => p.contractId === id)).toBe(true);
    await app.close();
  });
});
