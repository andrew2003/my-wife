import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS } from "@my-wife/contracts";
import {
  createApp,
  createBudgetReaders,
  createUserSettingsReaders,
  InMemoryContractStore,
} from "../src/index";

const USER = "11111111-1111-4111-8111-111111111111";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const TIERS = [
  { points: 3, amountVnd: 10000 },
  { points: 9, amountVnd: 70000 },
];
const BUDGET_UNLOCK = { kind: "maturity_date", value: "2026-04-26" };
/** How the web reads "not recorded". */
const UNRECORDED = { kind: "goal", value: "stub" };

type Reply = { status: number; body: unknown };
const okReply = (data: unknown): Reply => ({ status: 200, body: { ok: true, data } });
const NOT_FOUND: Reply = {
  status: 404,
  body: { ok: false, error: { code: "budget.cycle_not_found" } },
};
const DOWN: Reply = { status: 500, body: { ok: false } };

function setup(init: { values?: Record<string, unknown>; identity?: Reply; budget?: Reply }) {
  const state = { values: init.values ?? {} };
  const budget = init.budget ?? okReply({ penaltySavingsUnlock: BUDGET_UNLOCK });
  const fetchFn = (async (url: string) => {
    const reply = url.startsWith("http://identity")
      ? (init.identity ?? okReply({ values: state.values }))
      : url === "http://budget/budget/sample-cycle"
        ? budget
        : DOWN;
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }) as typeof fetch;
  const store = new InMemoryContractStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    contractStore: store,
    ...createUserSettingsReaders({ identityUrl: () => "http://identity", fetchFn }),
    ...createBudgetReaders({ budgetUrl: () => "http://budget", fetchFn }),
  });
  const sign = () =>
    app.inject({
      method: "POST",
      url: "/contracts/sign",
      headers: { "x-user-id": USER },
      payload: { cycleId: CYCLE },
    });
  return { state, store, sign };
}

const CHOSEN = { "fault.thresholds": TIERS, "penalty.weekly_cap_vnd": 90000 };

describe("signed contract summary", () => {
  const rows = [
    {
      name: "the user's tiers and cap, with budget's date for the default unlock",
      values: CHOSEN,
      expected: { thresholds: TIERS, weeklyCapVnd: 90000, penaltySavingsUnlock: BUDGET_UNLOCK },
    },
    {
      name: "registry defaults for settings the user never changed",
      values: {},
      expected: {
        thresholds: SETTINGS["fault.thresholds"].default,
        weeklyCapVnd: SETTINGS["penalty.weekly_cap_vnd"].default,
        penaltySavingsUnlock: BUDGET_UNLOCK,
      },
    },
    {
      name: "an unlock date chosen by the user",
      values: { ...CHOSEN, "contract.penalty_savings_unlock": { date: "2027-03-31" } },
      expected: {
        thresholds: TIERS,
        weeklyCapVnd: 90000,
        penaltySavingsUnlock: { kind: "maturity_date", value: "2027-03-31" },
      },
    },
    {
      name: "a goal amount chosen by the user, as whole VND digits",
      values: { ...CHOSEN, "contract.penalty_savings_unlock": { goalAmountVnd: 5000000 } },
      expected: {
        thresholds: TIERS,
        weeklyCapVnd: 90000,
        penaltySavingsUnlock: { kind: "goal", value: "5000000" },
      },
    },
    {
      name: "no budget cycle leaves only the default unlock unrecorded",
      values: CHOSEN,
      budget: NOT_FOUND,
      expected: { thresholds: TIERS, weeklyCapVnd: 90000, penaltySavingsUnlock: UNRECORDED },
    },
    {
      name: "a budget record without an unlock date leaves it unrecorded",
      values: CHOSEN,
      budget: okReply({}),
      expected: { thresholds: TIERS, weeklyCapVnd: 90000, penaltySavingsUnlock: UNRECORDED },
    },
  ];
  it.each(rows)("$name", async ({ values, budget, expected }) => {
    const { sign, store } = setup({ values, budget });
    const res = await sign();
    expect(res.statusCode).toBe(200);
    expect(res.json().data.contract.summary).toMatchObject(expected);
    expect(store.findSigned(USER, CYCLE)?.summary).toMatchObject(expected);
  });

  const failures = [
    { name: "identity is down", identity: DOWN },
    { name: "budget is down", budget: DOWN },
    { name: "budget answers an untyped 404", budget: { status: 404, body: {} } },
    {
      name: "budget answers a malformed unlock",
      budget: okReply({ penaltySavingsUnlock: { kind: "never" } }),
    },
  ];
  it.each(failures)("stores nothing when $name", async ({ identity, budget }) => {
    const { sign, store } = setup({ values: CHOSEN, identity, budget });
    expect((await sign()).statusCode).toBe(500);
    expect(store.findSigned(USER, CYCLE)).toBeUndefined();
  });

  it("does not change when settings change afterwards", async () => {
    const { state, sign, store } = setup({ values: CHOSEN });
    const first = (await sign()).json().data.contract;
    state.values = {
      "fault.thresholds": [{ points: 1, amountVnd: 1000 }],
      "penalty.weekly_cap_vnd": 1,
      "contract.penalty_savings_unlock": { date: "2030-01-01" },
    };
    expect((await sign()).json().data.contract).toEqual(first);
    expect(store.findSigned(USER, CYCLE)).toEqual(first);
    expect(first.summary.weeklyCapVnd).toBe(90000);
  });
});
