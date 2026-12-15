import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createContractSignedHandler, createCycleApprover } from "../src/approval";
import { validatePlan, type PlanProblemCode } from "../src/plan-checks";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");

async function draft() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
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
  return { store, record: (await store.find("u1"))! };
}

describe("validatePlan", () => {
  it("passes a fresh sample draft", async () => {
    const { record } = await draft();
    expect(validatePlan(record)).toEqual({ ok: true, problems: [] });
  });

  const cases: {
    name: string;
    mutate: (r: Awaited<ReturnType<typeof draft>>["record"]) => void;
    expected: { code: PlanProblemCode; tab: string; entityId: string | null; field: string }[];
  }[] = [
    {
      name: "category amounts do not sum to the cycle total",
      mutate: (r) => {
        r.categories[0]!.cycleLimitVnd += 1_000;
      },
      expected: [
        {
          code: "categories_sum_mismatch",
          tab: "categories",
          entityId: null,
          field: "cycleLimitVnd",
        },
      ],
    },
    {
      name: "a category without an account",
      mutate: (r) => {
        r.categories[1]!.bankAccountId = "missing";
      },
      expected: [
        { code: "category_without_account", tab: "categories", entityId: "", field: "account" },
      ],
    },
    {
      name: "week limits do not sum to the cycle total",
      mutate: (r) => {
        r.plan!.weekLimitsVnd[0]! += 5;
      },
      expected: [
        { code: "week_limits_sum_mismatch", tab: "cycle", entityId: null, field: "weekLimitsVnd" },
      ],
    },
    {
      name: "a category with an empty name",
      mutate: (r) => {
        r.categories[2]!.name = " ";
      },
      expected: [{ code: "category_name_empty", tab: "categories", entityId: "", field: "name" }],
    },
  ];

  it.each(cases)("$name", async ({ mutate, expected }) => {
    const { record } = await draft();
    mutate(record);
    const result = validatePlan(record);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.code)).toEqual(expected.map((e) => e.code));
    result.problems.forEach((p, i) => {
      expect(p.link.tab).toBe(expected[i]!.tab);
      expect(p.link.field).toBe(expected[i]!.field);
      if (expected[i]!.entityId === null) expect(p.link.entityId).toBeNull();
      else expect(p.link.entityId).toEqual(expect.any(String));
      expect(p.messageKey).toBe(`budget.plan_check.${p.code}`);
    });
  });

  it("lists every problem, not just the first", async () => {
    const { record } = await draft();
    record.categories[0]!.cycleLimitVnd += 1;
    record.categories[1]!.bankAccountId = "missing";
    record.categories[2]!.bankAccountId = "missing";
    const codes = validatePlan(record).problems.map((p) => p.code);
    expect(codes).toEqual([
      "categories_sum_mismatch",
      "category_without_account",
      "category_without_account",
    ]);
  });
});

describe("a plan with a problem cannot be signed", () => {
  it("approval refuses with the list of problems", async () => {
    const { store, record } = await draft();
    record.categories[0]!.cycleLimitVnd += 1;
    await createContractSignedHandler({ store })({
      id: "s1",
      type: "contract.signed",
      occurredAt: NOW.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { contractId: "k1", cycleId: record.cycle.id, version: 1 },
    } as EventEnvelope);
    const approve = createCycleApprover({ store, now: () => NOW, publish: () => undefined });
    const res = await approve({ userId: "u1", cycleId: record.cycle.id, commitmentId: "k1" });
    expect(res).toMatchObject({ ok: false, error: { code: "budget.plan_invalid" } });
    expect((await store.find("u1"))!.cycle.state).toBe("draft");
  });

  it("GET /budget/plan/checks reports canSign false with problems", async () => {
    const { store, record } = await draft();
    record.categories[0]!.cycleLimitVnd += 1;
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({
      method: "GET",
      url: "/budget/plan/checks",
      headers: { "x-user-id": "u1" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.canSign).toBe(false);
    expect(body.data.problems).toHaveLength(1);
    expect(body.data.problems[0].link).toMatchObject({ tab: "categories", entityId: null });
  });

  it("requires the gateway user id and an existing cycle", async () => {
    const app = await createApp(config);
    expect((await app.inject({ method: "GET", url: "/budget/plan/checks" })).statusCode).toBe(401);
    const res = await app.inject({
      method: "GET",
      url: "/budget/plan/checks",
      headers: { "x-user-id": "nobody" },
    });
    expect(res.statusCode).toBe(404);
  });
});
