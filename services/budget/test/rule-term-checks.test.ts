import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { PlanChecksResponseSchema, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { validateRuleTerms } from "../src/plan-checks";
import { createRuleTermsReader, type CheckedRuleTerms } from "../src/rule-terms-reader";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const headers = { "x-user-id": "u1" };

const VALID: CheckedRuleTerms = {
  tiers: [...SETTINGS["fault.thresholds"].default],
  weeklyCapVnd: SETTINGS["penalty.weekly_cap_vnd"].default,
  cleanStreakDays: SETTINGS["reward.clean_streak_days"].default,
  rewardAmountVnd: SETTINGS["reward.unlock_amount_vnd"].default,
  unlock: { kind: "maturity_date", date: "2027-03-31" },
};
const tier = (points: number, amountVnd: number) => ({ points, amountVnd });
const rules = (code: string, field: string, params: Record<string, number> = {}) => ({
  code,
  messageKey: `budget.plan_check.${code}`,
  params,
  link: { tab: "rules", entityId: null, field },
});

const cases: { name: string; change: Partial<CheckedRuleTerms>; expected: unknown[] }[] = [
  { name: "the defaults pass", change: {}, expected: [] },
  { name: "one tier passes", change: { tiers: [tier(1, 1)] }, expected: [] },
  {
    name: "equal amounts on rising points pass",
    change: { tiers: [tier(3, 50_000), tier(6, 50_000)] },
    expected: [],
  },
  {
    name: "no tiers",
    change: { tiers: [] },
    expected: [rules("penalty_tiers_missing", "tiers")],
  },
  {
    name: "tier points below one",
    change: { tiers: [tier(0, 50_000)] },
    expected: [rules("penalty_tier_points_invalid", "tiers", { tier: 1 })],
  },
  {
    name: "tier amount zero",
    change: { tiers: [tier(3, 50_000), tier(6, 0)] },
    expected: [
      rules("penalty_tier_amount_invalid", "tiers", { tier: 2 }),
      rules("penalty_tier_amount_descending", "tiers", { tier: 2, previous: 1 }),
    ],
  },
  {
    name: "equal points",
    change: { tiers: [tier(3, 50_000), tier(3, 100_000)] },
    expected: [rules("penalty_tier_points_not_ascending", "tiers", { tier: 2, previous: 1 })],
  },
  {
    name: "points out of order",
    change: { tiers: [tier(6, 50_000), tier(3, 100_000)] },
    expected: [rules("penalty_tier_points_not_ascending", "tiers", { tier: 2, previous: 1 })],
  },
  {
    name: "amount one VND lower than the tier before",
    change: { tiers: [tier(3, 50_000), tier(6, 49_999)] },
    expected: [rules("penalty_tier_amount_descending", "tiers", { tier: 2, previous: 1 })],
  },
  {
    name: "weekly cap zero",
    change: { weeklyCapVnd: 0 },
    expected: [rules("weekly_cap_zero", "weeklyCapVnd")],
  },
  {
    name: "streak below one day",
    change: { cleanStreakDays: 0 },
    expected: [rules("reward_streak_invalid", "cleanStreakDays")],
  },
  {
    name: "reward amount zero",
    change: { rewardAmountVnd: 0 },
    expected: [rules("reward_amount_zero", "rewardAmountVnd")],
  },
  {
    name: "no unlock condition",
    change: { unlock: null },
    expected: [rules("penalty_savings_unlock_missing", "unlock")],
  },
];

describe("validateRuleTerms", () => {
  it.each(cases)("$name", ({ change, expected }) => {
    expect(validateRuleTerms({ ...VALID, ...change })).toEqual(expected);
  });
});

async function setup(
  read: (userId: string, cycle: "current" | "next") => Promise<CheckedRuleTerms>,
) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = (await store.find("u1"))!;
  for (const a of record.accounts) a.emailNotificationsConfirmed = true;
  record.cycle.state = "running";
  record.nextDraft = {
    cycle: { ...record.cycle, id: "next-cycle", sequence: record.cycle.sequence + 1 },
    plan: structuredClone(record.plan!),
    categories: structuredClone(record.categories),
  } as NonNullable<typeof record.nextDraft>;
  const app = await createApp(config, { store, now: () => NOW, readRuleTerms: read });
  const checks = (query = "") =>
    app.inject({ method: "GET", url: `/budget/plan/checks${query}`, headers });
  return { record, checks };
}

describe("GET /budget/plan/checks with rule terms", () => {
  it("lists the problems of the terms of the viewed cycle", async () => {
    const asked: string[] = [];
    const { checks } = await setup(async (userId, cycle) => {
      asked.push(`${userId}:${cycle}`);
      return cycle === "next" ? { ...VALID, weeklyCapVnd: 0 } : VALID;
    });
    const next = await checks("?cycle=next");
    expect(PlanChecksResponseSchema.parse(next.json())).toEqual(next.json());
    expect(next.json().data).toEqual({
      ok: false,
      problems: [rules("weekly_cap_zero", "weeklyCapVnd")],
    });
    expect((await checks()).json().data).toEqual({ ok: true, problems: [] });
    expect(asked).toEqual(["u1:next", "u1:current"]);
  });

  it("answers no verdict when the terms cannot be read", async () => {
    const { checks } = await setup(async () => {
      throw new Error("identity down");
    });
    const res = await checks();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, error: { code: "budget.terms_unavailable" } });
  });
});

describe("createRuleTermsReader", () => {
  const reader = (status: number, body: unknown, seen: string[] = []) =>
    createRuleTermsReader({
      identityUrl: () => "http://identity",
      fetchFn: async (input, init) => {
        seen.push(`${String(input)} ${JSON.stringify(init?.headers)}`);
        return new Response(JSON.stringify(body), { status });
      },
    });

  it("reads the terms of the asked cycle from identity, also invalid ones", async () => {
    const seen: string[] = [];
    const terms = { ...VALID, tiers: [tier(0, 0)], cleanStreakDays: 0 };
    const read = reader(200, { ok: true, data: { terms } }, seen);
    expect(await read("u1", "next")).toEqual(terms);
    expect(seen).toEqual(['http://identity/settings/rule-terms?cycle=next {"x-user-id":"u1"}']);
  });

  it.each([
    { name: "an error status", status: 503, body: { ok: false } },
    { name: "no terms", status: 200, body: { ok: true, data: {} } },
    { name: "a cap that is not a number", status: 200, body: { ok: true, data: { terms: {} } } },
  ])("throws on $name", async ({ status, body }) => {
    await expect(reader(status, body)("u1", "current")).rejects.toThrow();
  });
});
