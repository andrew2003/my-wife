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
  const record = (await store.find("u1"))!;
  // A signable draft: the bank mail of every account is confirmed by a test receipt.
  for (const a of record.accounts) a.emailNotificationsConfirmed = true;
  return { store, record };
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
      /** Set to link to the account of this kind instead of a category. */
      account?: "spending" | "penalty_savings";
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
      expected: [
        { code: "invalid_amount", tab: "cycle", field: "weekLimitsVnd" },
        { code: "week_limits_below_total", tab: "cycle", field: "weekLimitsVnd" },
      ],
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
      name: "week limits below the cycle total",
      mutate: (r) => {
        r.plan!.weekLimitsVnd[0]! -= 1_000;
      },
      expected: [{ code: "week_limits_below_total", tab: "cycle", field: "weekLimitsVnd" }],
    },
    {
      name: "a week at zero",
      mutate: (r) => {
        const w = r.plan!.weekLimitsVnd;
        w[1]! += w[0]!;
        w[0]! = 0;
      },
      expected: [{ code: "week_limit_zero", tab: "cycle", field: "weekLimitsVnd" }],
    },
    {
      // The BudgetSheet artboard lists the unallocated total before the weeks without a limit.
      name: "a week at zero and money left unallocated",
      mutate: (r) => {
        r.plan!.weekLimitsVnd[0]! = 0;
      },
      expected: [
        { code: "week_limits_below_total", tab: "cycle", field: "weekLimitsVnd" },
        { code: "week_limit_zero", tab: "cycle", field: "weekLimitsVnd" },
      ],
    },
    {
      name: "a category at zero",
      mutate: (r) => {
        r.plan!.totalVnd -= r.categories[1]!.cycleLimitVnd;
        r.plan!.weekLimitsVnd[3]! -= r.categories[1]!.cycleLimitVnd;
        r.categories[1]!.cycleLimitVnd = 0;
      },
      expected: [
        { code: "category_amount_zero", tab: "categories", field: "cycleLimitVnd", category: 1 },
      ],
    },
    {
      name: "a missing category code",
      mutate: (r) => {
        r.categories[1]!.shortCode = " ";
      },
      expected: [
        { code: "category_code_missing", tab: "categories", field: "shortCode", category: 1 },
      ],
    },
    {
      name: "a duplicate category code (case-insensitive)",
      mutate: (r) => {
        r.categories[1]!.shortCode = r.categories[0]!.shortCode.toLowerCase();
      },
      expected: [
        { code: "category_code_duplicate", tab: "categories", field: "shortCode", category: 0 },
        { code: "category_code_duplicate", tab: "categories", field: "shortCode", category: 1 },
      ],
    },
    {
      name: "a reserved category code",
      mutate: (r) => {
        r.categories[2]!.shortCode = "mw";
      },
      expected: [
        { code: "category_code_reserved", tab: "categories", field: "shortCode", category: 2 },
      ],
    },
    {
      name: "no want category",
      mutate: (r) => {
        for (const c of r.categories) if (c.priority === "want") c.priority = "need";
      },
      expected: [{ code: "no_want_category", tab: "rules", field: "wantDeductionOrder" }],
    },
    {
      name: "a penalty savings account managing a category",
      mutate: (r) => {
        const acc = r.accounts.find((a) => a.kind === "penalty_savings")!;
        r.categories[0]!.bankAccountId = acc.id;
      },
      expected: [
        {
          code: "penalty_savings_manages_category",
          tab: "categories",
          field: "account",
          category: 0,
        },
      ],
    },
    {
      name: "an account with a cycle amount whose bank mail is unconfirmed",
      mutate: (r) => {
        r.accounts.find((a) => a.kind === "spending")!.emailNotificationsConfirmed = false;
      },
      expected: [
        {
          code: "account_mail_unconfirmed",
          tab: "accounts",
          field: "mailSender",
          account: "spending",
        },
      ],
    },
    {
      name: "no penalty savings account",
      mutate: (r) => {
        const fund = r.categories.find((c) => c.key === "penalties")!;
        fund.bankAccountId = r.accounts.find((a) => a.kind === "spending")!.id;
        r.accounts = r.accounts.filter((a) => a.kind !== "penalty_savings");
      },
      expected: [{ code: "penalty_savings_account_missing", tab: "accounts", field: "kind" }],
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
      const expectedId = e.account
        ? record.accounts.find((a) => a.kind === e.account)!.id
        : e.category === undefined
          ? null
          : record.categories[e.category]!.id;
      expect(p.link.entityId).toBe(expectedId);
      expect(p.messageKey).toBe(`budget.plan_check.${p.code}`);
    });
  });

  it("passes the penalties category at 0 on the penalty savings account", async () => {
    const { record } = await draft();
    const fund = record.categories.find((c) => c.key === "penalties")!;
    const account = record.accounts.find((a) => a.kind === "penalty_savings")!;
    expect(fund.cycleLimitVnd).toBe(0);
    expect(fund.bankAccountId).toBe(account.id);
    expect(validatePlan(record)).toEqual({ ok: true, problems: [] });
  });

  it.each(["penalty_savings", "savings"] as const)(
    "does not ask for confirmed mail on a %s account with no cycle amount",
    async (kind) => {
      const { record } = await draft();
      const account = record.accounts.find((a) => a.kind === kind)!;
      for (const c of record.categories) {
        if (c.bankAccountId !== account.id || c.cycleLimitVnd === 0) continue;
        c.bankAccountId = record.accounts.find((a) => a.kind === "spending")!.id;
      }
      account.emailNotificationsConfirmed = false;
      expect(validatePlan(record)).toEqual({ ok: true, problems: [] });
    },
  );

  it("names the unconfirmed account", async () => {
    const { record } = await draft();
    const account = record.accounts.find((a) => a.kind === "spending")!;
    account.emailNotificationsConfirmed = false;
    expect(validatePlan(record).problems.map((p) => p.params)).toEqual([{ account: account.name }]);
  });

  it("with no bank account reports that once, not also the missing penalty savings", async () => {
    const { record } = await draft();
    record.accounts = [];
    const { problems } = validatePlan(record);
    expect(problems.filter((p) => p.code === "bank_account_missing").map((p) => p.link)).toEqual([
      { tab: "accounts", entityId: null, field: "kind" },
    ]);
    expect(problems.map((p) => p.code)).not.toContain("penalty_savings_account_missing");
    expect(problems.map((p) => p.code)).not.toContain("account_mail_unconfirmed");
  });

  it("a total of zero lists the total, every week and every category at zero", async () => {
    const { record } = await draft();
    record.plan!.totalVnd = 0;
    record.plan!.weekLimitsVnd = record.plan!.weekLimitsVnd.map(() => 0);
    for (const c of record.categories) c.cycleLimitVnd = 0;
    const result = validatePlan(record);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.code)).toEqual([
      "total_zero",
      ...record.plan!.weekLimitsVnd.map(() => "week_limit_zero"),
      // The built-in penalties category starts at 0 by design.
      ...record.categories.filter((c) => c.key !== "penalties").map(() => "category_amount_zero"),
    ]);
    expect(result.problems.find((p) => p.code === "week_limit_zero")!.params).toEqual({ week: 1 });
  });

  it("every link points to one of the four tabs", async () => {
    const { record } = await draft();
    record.plan!.totalVnd = 0;
    record.categories[0]!.shortCode = "";
    for (const c of record.categories) if (c.priority === "want") c.priority = "need";
    record.categories[1]!.bankAccountId = "missing";
    for (const p of validatePlan(record).problems) {
      expect(["cycle", "categories", "accounts", "rules"]).toContain(p.link.tab);
    }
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

  it("approval refuses a plan without a penalty savings account", async () => {
    const { store, record } = await draft();
    const spending = record.accounts.find((a) => a.kind === "spending")!;
    record.categories.find((c) => c.key === "penalties")!.bankAccountId = spending.id;
    record.accounts = record.accounts.filter((a) => a.kind !== "penalty_savings");
    const res = await approveWith(record, store);
    expect(res).toMatchObject({ ok: false, error: { code: "budget.plan_invalid" } });
    expect((await store.find("u1"))!.cycle.state).toBe("draft");
  });

  it("approval keeps its own error when only the bank mail is unconfirmed", async () => {
    const { store, record } = await draft();
    const spending = record.accounts.find((a) => a.kind === "spending")!;
    spending.emailNotificationsConfirmed = false;
    const res = await approveWith(record, store);
    expect(res).toMatchObject({
      ok: false,
      error: { code: "budget.account_unconfirmed", details: { accountIds: [spending.id] } },
    });
    expect((await store.find("u1"))!.cycle.state).toBe("draft");
  });

  it("a valid draft still signs and is approved", async () => {
    const { store, record } = await draft();
    for (const a of record.accounts) a.emailNotificationsConfirmed = true;
    const res = await approveWith(record, store);
    expect(res).toMatchObject({ ok: true });
    expect((await store.find("u1"))!.cycle.state).toBe("awaiting_funds");
  });

  it("GET /budget/plan/checks reports ok false with problems", async () => {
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
    expect(body.data.ok).toBe(false);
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
