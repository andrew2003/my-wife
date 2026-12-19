import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { PenaltyPreviewResponseSchema, SETTINGS, type RuleTerms } from "@my-wife/contracts";
import { createApp, type RulesDeps } from "../src/app";
import { previewPenalty } from "../src/weekly-penalty";
import { createUserSettingsReaders } from "../src/user-settings";

const USER = "11111111-1111-4111-8111-111111111111";
const FIRST = "22222222-2222-4222-8222-222222222221";
const SECOND = "22222222-2222-4222-8222-222222222222";
const config = loadConfig({ SESSION_SECRET: "s".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": USER };

const TERMS: RuleTerms = {
  tiers: [
    { points: 3, amountVnd: 50_000 },
    { points: 6, amountVnd: 100_000 },
    { points: 10, amountVnd: 200_000 },
  ],
  weeklyCapVnd: 200_000,
  withdrawalExtraPercent: SETTINGS["penalty.withdrawal_extra_percent"].default,
  cleanStreakDays: SETTINGS["reward.clean_streak_days"].default,
  rewardAmountVnd: SETTINGS["reward.unlock_amount_vnd"].default,
  deductionOrder: [FIRST, SECOND],
  unlock: null,
};

const row = (
  tierPoints: number | null,
  penaltyVnd: number,
  paidVnd: number,
  carriedVnd: number,
  firstCategoryId: string | null,
) => ({ tierPoints, penaltyVnd, paidVnd, carriedVnd, firstCategoryId });

// Tiers 3/6/10 points at 50.000/100.000/200.000 and cap 200.000, as in the demo seed.
const cases: { name: string; points: number; change?: Partial<RuleTerms>; expected: unknown }[] = [
  { name: "zero points", points: 0, expected: row(null, 0, 0, 0, null) },
  { name: "one below the first tier", points: 2, expected: row(null, 0, 0, 0, null) },
  { name: "at the first tier", points: 3, expected: row(3, 50_000, 50_000, 0, FIRST) },
  { name: "between tiers", points: 7, expected: row(6, 100_000, 100_000, 0, FIRST) },
  { name: "at the cap", points: 10, expected: row(10, 200_000, 200_000, 0, FIRST) },
  {
    name: "one VND over the cap",
    points: 12,
    change: { weeklyCapVnd: 199_999 },
    expected: row(10, 200_000, 199_999, 1, FIRST),
  },
  {
    name: "a zero cap carries everything",
    points: 3,
    change: { weeklyCapVnd: 0 },
    expected: row(3, 50_000, 0, 50_000, null),
  },
  { name: "no tiers", points: 7, change: { tiers: [] }, expected: row(null, 0, 0, 0, null) },
  {
    name: "no want category",
    points: 7,
    change: { deductionOrder: [] },
    expected: row(6, 100_000, 100_000, 0, null),
  },
];

describe("previewPenalty", () => {
  it.each(cases)("$name", ({ points, change, expected }) => {
    expect(previewPenalty(points, { ...TERMS, ...change })).toEqual(expected);
  });
});

async function setup(deps: RulesDeps) {
  const app = await createApp(config, deps);
  return (query: string, as: Record<string, string> = headers) =>
    app.inject({ method: "GET", url: `/penalties/preview${query}`, headers: as });
}

describe("GET /penalties/preview", () => {
  const next: RuleTerms = { ...TERMS, tiers: [{ points: 4, amountVnd: 60_000 }] };
  const readRuleTerms: RulesDeps["readRuleTerms"] = async (_u, cycle) =>
    cycle === "next" ? next : TERMS;

  it("computes from the terms of the asked cycle, current by default", async () => {
    const get = await setup({ readRuleTerms });
    for (const [query, expected] of [
      ["?points=7", row(6, 100_000, 100_000, 0, FIRST)],
      ["?points=7&cycle=current", row(6, 100_000, 100_000, 0, FIRST)],
      ["?points=7&cycle=next", row(4, 60_000, 60_000, 0, FIRST)],
    ] as const) {
      const res = await get(query);
      expect(res.statusCode).toBe(200);
      expect(PenaltyPreviewResponseSchema.parse(res.json())).toEqual(res.json());
      expect(res.json().data).toEqual(expected);
    }
  });

  it.each([
    "",
    "?points=",
    "?points=-1",
    "?points=1.5",
    "?points=abc",
    "?points=99999999999999999999",
    "?points=1&points=2",
    "?points=3&cycle=later",
  ])("refuses %s", async (query) => {
    const get = await setup({ readRuleTerms });
    const res = await get(query);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_request");
  });

  it("needs a user", async () => {
    const get = await setup({ readRuleTerms });
    expect((await get("?points=1", {})).statusCode).toBe(401);
  });

  it("says when there is no next draft", async () => {
    const get = await setup({ readRuleTerms: async () => null });
    const res = await get("?points=3&cycle=next");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, error: { code: "rules.no_next_draft" } });
  });

  it.each([
    { name: "the read fails", deps: { readRuleTerms: () => Promise.reject(new Error("down")) } },
    { name: "no reader is wired", deps: {} },
  ])("computes nothing when $name", async ({ deps }) => {
    const get = await setup(deps);
    const res = await get("?points=3");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, error: { code: "rules.terms_unavailable" } });
  });
});

describe("readRuleTerms of the identity readers", () => {
  const readers = (status: number, body: unknown, seen: string[] = []) =>
    createUserSettingsReaders({
      identityUrl: () => "http://identity",
      fetchFn: async (input) => {
        seen.push(String(input));
        return new Response(JSON.stringify(body), { status });
      },
    });
  const view = { cycle: "next", cycleId: SECOND, signed: false, terms: TERMS };

  it("reads the terms of the asked cycle", async () => {
    const seen: string[] = [];
    const found = await readers(200, { ok: true, data: view }, seen).readRuleTerms(USER, "next");
    expect(found).toEqual(TERMS);
    expect(seen).toEqual(["http://identity/settings/rule-terms?cycle=next"]);
  });

  it("answers null when identity has no next draft", async () => {
    const body = { ok: false, error: { code: "identity.no_next_draft" } };
    expect(await readers(404, body).readRuleTerms(USER, "next")).toBeNull();
  });

  it.each([
    { name: "another 404", status: 404, body: { ok: false, error: { code: "not_found" } } },
    { name: "an unexpected body", status: 200, body: { ok: true, data: {} } },
  ])("throws on $name", async ({ status, body }) => {
    await expect(readers(status, body).readRuleTerms(USER, "next")).rejects.toThrow();
  });
});
