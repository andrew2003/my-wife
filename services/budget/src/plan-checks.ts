import type { SampleBudgetRecord } from "./onboarding";
import type { CheckedRuleTerms } from "./rule-terms-reader";
import { RESERVED_SHORT_CODES } from "./transfer-codes";

/** Every kind of problem the checks box can list (spec 60-web section 7). */
export const PLAN_PROBLEM_CODES = [
  "plan_missing",
  "invalid_amount",
  "categories_sum_mismatch",
  "week_limits_exceed_total",
  "category_without_account",
  "category_name_empty",
  "total_zero",
  "week_limits_below_total",
  "week_limit_zero",
  "category_amount_zero",
  "category_code_missing",
  "category_code_duplicate",
  "category_code_reserved",
  "no_want_category",
  "penalty_savings_manages_category",
  "bank_account_missing",
  "penalty_savings_account_missing",
  "account_mail_unconfirmed",
  "penalty_tiers_missing",
  "penalty_tier_points_invalid",
  "penalty_tier_amount_invalid",
  "penalty_tier_points_not_ascending",
  "penalty_tier_amount_descending",
  "weekly_cap_zero",
  "reward_streak_invalid",
  "reward_amount_zero",
  "penalty_savings_unlock_missing",
] as const;
export type PlanProblemCode = (typeof PLAN_PROBLEM_CODES)[number];

/** Where the web jumps to: a sheet section, an optional row and the field. */
export interface PlanProblemLink {
  tab: "cycle" | "categories" | "accounts" | "rules";
  /** The row, or null when the problem is about the section as a whole. */
  entityId: string | null;
  field: string;
}

export interface PlanProblem {
  code: PlanProblemCode;
  /** Locale key of the message; the web renders it with `params`. */
  messageKey: `budget.plan_check.${PlanProblemCode}`;
  params: Record<string, string | number>;
  link: PlanProblemLink;
}

export interface PlanChecks {
  /** False while any problem remains: the plan cannot be signed. */
  ok: boolean;
  problems: PlanProblem[];
}

/** Sample key of the built-in category that collects penalty money. */
const PENALTY_CATEGORY_KEY = "penalties";

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/**
 * Pure: every problem of a draft plan, in a stable order (cycle, then categories in record
 * order). A plan with at least one problem cannot be signed. Integer VND throughout.
 */
export function validatePlan(
  record: Pick<SampleBudgetRecord, "plan" | "categories" | "accounts">,
): PlanChecks {
  const problems: PlanProblem[] = [];
  const add = (code: PlanProblemCode, link: PlanProblemLink, params: PlanProblem["params"] = {}) =>
    problems.push({ code, messageKey: `budget.plan_check.${code}`, params, link });
  const { plan } = record;

  const validVnd = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

  if (!plan) {
    add("plan_missing", { tab: "cycle", entityId: null, field: "totalVnd" });
  } else {
    if (!validVnd(plan.totalVnd)) {
      add("invalid_amount", { tab: "cycle", entityId: null, field: "totalVnd" });
    }
    if (plan.totalVnd === 0) {
      add("total_zero", { tab: "cycle", entityId: null, field: "totalVnd" });
    }
    const weekLink = { tab: "cycle", entityId: null, field: "weekLimitsVnd" } as const;
    plan.weekLimitsVnd.forEach((v, i) => {
      if (!validVnd(v)) add("invalid_amount", weekLink, { week: i + 1 });
    });
    // The weeks must add up exactly to the cycle total (spec 60-web section 7, ADR 0103).
    const weeksTotal = sum(plan.weekLimitsVnd);
    if (weeksTotal !== plan.totalVnd) {
      add(
        weeksTotal > plan.totalVnd ? "week_limits_exceed_total" : "week_limits_below_total",
        weekLink,
        {
          expectedVnd: plan.totalVnd,
          actualVnd: weeksTotal,
        },
      );
    }
    // After the sum, as the BudgetSheet artboard lists them.
    plan.weekLimitsVnd.forEach((v, i) => {
      if (v === 0) add("week_limit_zero", weekLink, { week: i + 1 });
    });
    const categoriesTotal = sum(record.categories.map((c) => c.cycleLimitVnd));
    if (categoriesTotal !== plan.totalVnd) {
      add(
        "categories_sum_mismatch",
        { tab: "categories", entityId: null, field: "cycleLimitVnd" },
        { expectedVnd: plan.totalVnd, actualVnd: categoriesTotal },
      );
    }
  }

  const accountIds = new Set(record.accounts.map((a) => a.id));
  const penaltySavingsIds = new Set(
    record.accounts.filter((a) => a.kind === "penalty_savings").map((a) => a.id),
  );
  const codeCounts = new Map<string, number>();
  for (const c of record.categories) {
    const code = c.shortCode.trim().toUpperCase();
    if (code !== "") codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
  }
  // Penalty savings account id to the first planned category it manages.
  const penaltyManaged = new Map<string, string>();
  for (const c of record.categories) {
    // The built-in penalties category lives on the penalty savings account and starts at 0: it
    // receives penalty money and is not planned spending, so it is exempt from those two checks.
    const isPenaltyFund = c.key === PENALTY_CATEGORY_KEY;
    if (c.name.trim() === "") {
      add("category_name_empty", { tab: "categories", entityId: c.id, field: "name" });
    }
    if (!validVnd(c.cycleLimitVnd)) {
      add("invalid_amount", { tab: "categories", entityId: c.id, field: "cycleLimitVnd" });
    }
    if (!isPenaltyFund && c.cycleLimitVnd === 0) {
      add(
        "category_amount_zero",
        { tab: "categories", entityId: c.id, field: "cycleLimitVnd" },
        { category: c.name },
      );
    }
    const code = c.shortCode.trim().toUpperCase();
    const codeLink = { tab: "categories", entityId: c.id, field: "shortCode" } as const;
    if (code === "") {
      add("category_code_missing", codeLink, { category: c.name });
    } else if (RESERVED_SHORT_CODES.includes(code)) {
      add("category_code_reserved", codeLink, { category: c.name, code });
    } else if ((codeCounts.get(code) ?? 0) > 1) {
      add("category_code_duplicate", codeLink, { category: c.name, code });
    }
    const onPenaltySavings = penaltySavingsIds.has(c.bankAccountId);
    if (!isPenaltyFund && onPenaltySavings && !penaltyManaged.has(c.bankAccountId)) {
      penaltyManaged.set(c.bankAccountId, c.id);
    }
    if (!accountIds.has(c.bankAccountId)) {
      add(
        "category_without_account",
        { tab: "categories", entityId: c.id, field: "account" },
        { category: c.name },
      );
    }
  }
  if (record.accounts.length === 0) {
    add("bank_account_missing", { tab: "accounts", entityId: null, field: "kind" });
  }
  for (const a of record.accounts) {
    const held = record.categories.filter((c) => c.bankAccountId === a.id);
    // Money goes into this account, so its bank mail must be proven to check the receipts.
    if (sum(held.map((c) => c.cycleLimitVnd)) > 0 && !a.emailNotificationsConfirmed) {
      add(
        "account_mail_unconfirmed",
        { tab: "accounts", entityId: a.id, field: "mailSender" },
        { account: a.name },
      );
    }
    // Filed under Categories, as the BudgetSheet artboard does: the fix is to move the category.
    const managed = penaltyManaged.get(a.id);
    if (managed !== undefined) {
      add(
        "penalty_savings_manages_category",
        { tab: "categories", entityId: managed, field: "account" },
        { account: a.name },
      );
    }
  }
  if (record.accounts.length > 0 && penaltySavingsIds.size === 0) {
    add("penalty_savings_account_missing", { tab: "accounts", entityId: null, field: "kind" });
  }
  // Penalties are deducted only from want categories, so the rules need at least one.
  if (!record.categories.some((c) => c.priority === "want")) {
    add("no_want_category", { tab: "categories", entityId: null, field: "priority" });
  }
  return { ok: problems.length === 0, problems };
}

/** Pure: every problem of the rewards and penalties of a cycle, tier by tier first. */
export function validateRuleTerms(terms: CheckedRuleTerms): PlanProblem[] {
  const problems: PlanProblem[] = [];
  const add = (code: PlanProblemCode, field: string, params: PlanProblem["params"] = {}) =>
    problems.push({
      code,
      messageKey: `budget.plan_check.${code}`,
      params,
      link: { tab: "rules", entityId: null, field },
    });
  const atLeastOne = (n: number): boolean => Number.isSafeInteger(n) && n >= 1;

  if (terms.tiers.length === 0) add("penalty_tiers_missing", "tiers");
  terms.tiers.forEach((t, i) => {
    // Rows are numbered from 1, as the sheet lists them.
    const tier = i + 1;
    if (!atLeastOne(t.points)) add("penalty_tier_points_invalid", "tiers", { tier });
    if (!atLeastOne(t.amountVnd)) add("penalty_tier_amount_invalid", "tiers", { tier });
    const before = terms.tiers[i - 1];
    if (!before) return;
    if (t.points <= before.points) {
      add("penalty_tier_points_not_ascending", "tiers", { tier, previous: i });
    }
    if (t.amountVnd < before.amountVnd) {
      add("penalty_tier_amount_descending", "tiers", { tier, previous: i });
    }
  });
  if (!atLeastOne(terms.weeklyCapVnd)) add("weekly_cap_zero", "weeklyCapVnd");
  if (!atLeastOne(terms.cleanStreakDays)) add("reward_streak_invalid", "cleanStreakDays");
  if (!atLeastOne(terms.rewardAmountVnd)) add("reward_amount_zero", "rewardAmountVnd");
  if (terms.unlock === null) add("penalty_savings_unlock_missing", "unlock");
  return problems;
}
