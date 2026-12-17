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
  return { store, record: (await store.find("u1"))! };
}

type Rec = Awaited<ReturnType<typeof draft>>["record"];

describe("validatePlan", () => {
  it("passes a fresh sample draft", async () => {
    const { record } = await draft();
    expect(validatePlan(record)).toEqual({ ok: true, problems: [] });
  });

  const cases: {
    name: string;
    mutate: (r: Rec) => void;
    expected: {
      code: PlanProblemCode;
      tab: string;
      field: string;
      /** Index of the category the link must point to; omitted for a whole-section link. */
      category?: number;
    }[];
  }[] = [
    {
      name: "category amounts do not sum to the cycle total",
      mutate: (r) => {
        r.categories[0]!.cycleLimitVnd += 1_000;
      },
      expected: [{ code: "categories_sum_mismatch", tab: "categories", field: "cycleLimitVnd" }],
    },
    {
      name: "a category without an account",
      mutate: (r) => {
        r.categories[1]!.bankAccountId = "missing";
      },
      expected: [
        { code: "category_without_account", tab: "categories", field: "account", category: 1 },
      ],
    },
    {
      name: "week limits above the cycle total",
      mutate: (r) => {
        r.plan!.weekLimitsVnd[0]! += 5;
      },
      expected: [{ code: "week_limits_exceed_total", tab: "cycle", field: "weekLimitsVnd" }],
    },
    {
      name: "a negative category amount",
      mutate: (r) => {
        r.categories[0]!.cycleLimitVnd = -1_000;
      },
      expected: [
        { code: "categories_sum_mismatch", tab: "categories", field: "cycleLimitVnd" },
        { code: "invalid_amount", tab: "categories", field: "cycleLimitVnd", category: 0 },
      ],
    },
    {
      name: "a fractional category amount",
      mutate: (r) => {
        r.categories[2]!.cycleLimitVnd += 0.5;
      },
      expected: [
        { code: "categories_sum_mismatch", tab: "categories", field: "cycleLimitVnd" },
        { code: "invalid_amount", tab: "categories", field: "cycleLimitVnd", category: 2 },
      ],
    },
    {
      name: "a negative week limit",
      mutate: (r) => {
        r.plan!.weekLimitsVnd[0]! = -1;
      },
      expected: [{ code: "invalid_amount", tab: "cycle", field: "weekLimitsVnd" }],
    },
    {
      name: "a fractional week limit",
      mutate: (r) => {
        r.plan!.weekLimitsVnd[0]! += 0.5;
      },
      expected: [
        { code: "invalid_amount", tab: "cycle", field: "weekLimitsVnd" },
        { code: "week_limits_exceed_total", tab: "cycle", field: "weekLimitsVnd" },
      ],
    },
    {
      name: "a missing plan",
      mutate: (r) => {
        delete r.plan;
      },
      expected: [{ code: "plan_missing", tab: "cycle", field: "totalVnd" }],
    },
    {
      name: "a category with an empty name",
      mutate: (r) => {
        r.categories[2]!.name = " ";
      },
      expected: [{ code: "category_name_empty", tab: "categories", field: "name", category: 2 }],
    },
  ];

  it.each(cases)("$name", async ({ mutate, expected }) => {
    const { record } = await draft();
    mutate(record);
    const result = validatePlan(record);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.code)).toEqual(expected.map((e) => e.code));
    result.problems.forEach((p, i) => {
      const e = expected[i]!;
      expect(p.link.tab).toBe(e.tab);
      expect(p.link.field).toBe(e.field);
      expect(p.link.entityId).toBe(
        e.category === undefined ? null : record.categories[e.category]!.id,
      );
      expect(p.messageKey).toBe(`budget.plan_check.${p.code}`);
    });
  });

  it("allows week limits below the cycle total", async () => {
    const { record } = await draft();
    record.plan!.weekLimitsVnd[0]! -= 1_000;
    expect(validatePlan(record)).toEqual({ ok: true, problems: [] });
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

async function approveWith(record: Rec, store: MemorySampleBudgetStore) {
  await createContractSignedHandler({ store })({
    id: "s1",
    type: "contract.signed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { contractId: "k1", cycleId: record.cycle.id, version: 1 },
  } as EventEnvelope);
  const approve = createCycleApprover({ store, now: () => NOW, publish: () => undefined });
  return approve({ userId: "u1", cycleId: record.cycle.id, commitmentId: "k1" });
}

describe("a plan with a problem cannot be signed", () => {
  it.each([
    ["category sum", (r: Rec) => void (r.categories[0]!.cycleLimitVnd += 1)],
    ["week limits above the total", (r: Rec) => void (r.plan!.weekLimitsVnd[0]! += 1)],
    ["empty category name", (r: Rec) => void (r.categories[0]!.name = "")],
    ["missing plan", (r: Rec) => void delete r.plan],
  ])("approval refuses: %s", async (_name, mutate) => {
    const { store, record } = await draft();
    mutate(record);
    const res = await approveWith(record, store);
    expect(res).toMatchObject({ ok: false, error: { code: "budget.plan_invalid" } });
    expect((await store.find("u1"))!.cycle.state).toBe("draft");
  });

  it("a valid draft still signs and is approved", async () => {
    const { store, record } = await draft();
    for (const a of record.accounts) a.emailNotificationsConfirmed = true;
    const res = await approveWith(record, store);
    expect(res).toMatchObject({ ok: true });
    expect((await store.find("u1"))!.cycle.state).toBe("awaiting_funds");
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
