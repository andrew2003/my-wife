import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS } from "@my-wife/contracts";
import { createApp, type RulesDeps } from "../src/app";
import { InMemoryContractStore, stubContractSummary } from "../src/contract";
import { createUserSettingsReaders } from "../src/user-settings";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222221";
const HEADERS = { "x-user-id": USER };
const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });

/** An identity that answers different settings for the cycle being signed than in general. */
function identity(forCycle: Record<string, unknown>) {
  const calls: string[] = [];
  const readers = createUserSettingsReaders({
    identityUrl: () => "http://identity",
    fetchFn: async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url.replace("http://identity", "")}`);
      const values = url.includes("cycleId=") ? forCycle : {};
      return new Response(JSON.stringify({ ok: true, data: { values, changedKeys: [] } }));
    },
  });
  return { readers, calls };
}

const PENDING = {
  "fault.thresholds": [{ points: 4, amountVnd: 60_000 }],
  "penalty.weekly_cap_vnd": 300_000,
  "penalty.withdrawal_extra_percent": 30,
  "penalty.want_deduction_order": ["b2", "b1"],
  "reward.clean_streak_days": 21,
  "reward.unlock_amount_vnd": 300_000,
  "contract.penalty_savings_unlock": { goalAmountVnd: 7_000_000 },
};

async function setup(deps: RulesDeps) {
  const contractStore = new InMemoryContractStore();
  const app = await createApp(config, {
    contractStore,
    now: () => new Date("2026-11-16T01:00:00Z"),
    ...deps,
  });
  const sign = () =>
    app.inject({
      method: "POST",
      url: "/contracts/sign",
      headers: HEADERS,
      payload: { cycleId: CYCLE },
    });
  const terms = async (cycleId: string) =>
    (
      await app.inject({
        method: "GET",
        url: `/internal/signed-terms?cycleId=${cycleId}`,
        headers: HEADERS,
      })
    ).json().data;
  const open = () =>
    app.inject({
      method: "POST",
      url: "/events/cycle-opened",
      payload: {
        id: "e1",
        type: "cycle.opened",
        occurredAt: "2026-11-16T00:00:00.000Z",
        userId: USER,
        schemaVersion: 1,
        payload: { cycleId: CYCLE, sequence: 1, firstDay: "2026-11-16" },
      },
    });
  return { app, contractStore, sign, terms, open };
}

describe("signing a cycle", () => {
  it("records the settings identity holds for that cycle, then asks to apply them", async () => {
    const { readers, calls } = identity(PENDING);
    const { sign, terms } = await setup(readers);
    expect((await sign()).statusCode).toBe(200);
    expect(await terms(CYCLE)).toEqual({
      thresholds: PENDING["fault.thresholds"],
      weeklyCapVnd: 300_000,
      penaltySavingsUnlock: { kind: "goal", value: "7000000" },
      terms: expect.objectContaining({
        withdrawalExtraPercent: 30,
        wantDeductionOrder: ["b2", "b1"],
        cleanStreakDays: 21,
        unlockAmountVnd: 300_000,
      }),
    });
    expect(calls).toContain(`GET /internal/rule-terms/settings?cycleId=${CYCLE}`);
    expect(calls.at(-1)).toBe("POST /internal/rule-terms/apply");
  });

  it("stays signed when applying fails; cycle.opened retries it", async () => {
    let fail = true;
    let applied = 0;
    const { sign, open } = await setup({
      applyPendingTerms: async () => {
        if (fail) throw new Error("identity down");
        applied++;
      },
    });
    expect((await sign()).statusCode).toBe(200);
    expect((await open()).statusCode).toBe(500);
    fail = false;
    expect((await open()).statusCode).toBe(200);
    expect(applied).toBe(1);
  });
});

describe("GET /internal/signed-terms", () => {
  it("is null for an unsigned cycle and for a placeholder contract", async () => {
    const { terms, contractStore } = await setup({});
    expect(await terms(CYCLE)).toBeNull();
    contractStore.save(USER, {
      id: "33333333-3333-4333-8333-333333333333",
      cycleId: CYCLE,
      version: 1,
      signedAt: "2026-11-16T00:00:00.000Z",
      summary: stubContractSummary(),
    });
    expect(await terms(CYCLE)).toBeNull();
  });

  it("answers null terms for a contract stored without them", async () => {
    const { terms, contractStore } = await setup({});
    const summary = {
      ...stubContractSummary(),
      thresholds: [{ points: 3, amountVnd: 50_000 }],
      weeklyCapVnd: SETTINGS["penalty.weekly_cap_vnd"].default,
    };
    contractStore.save(USER, {
      id: "33333333-3333-4333-8333-333333333333",
      cycleId: CYCLE,
      version: 1,
      signedAt: "2026-11-16T00:00:00.000Z",
      summary,
    });
    expect((await terms(CYCLE)).terms).toBeNull();
  });
});
