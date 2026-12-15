import type { SampleBudgetRecord } from "./onboarding";

/** Every kind of problem the checks box can list (spec 60-web section 7). */
export const PLAN_PROBLEM_CODES = [
  "categories_sum_mismatch",
  "week_limits_sum_mismatch",
  "category_without_account",
  "category_name_empty",
] as const;
export type PlanProblemCode = (typeof PLAN_PROBLEM_CODES)[number];

/** Where the web jumps to: a sheet section, an optional row and the field. */
export interface PlanProblemLink {
  tab: "cycle" | "categories";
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

  if (plan) {
    const weeksTotal = sum(plan.weekLimitsVnd);
    if (weeksTotal !== plan.totalVnd) {
      add(
        "week_limits_sum_mismatch",
        { tab: "cycle", entityId: null, field: "weekLimitsVnd" },
        { expectedVnd: plan.totalVnd, actualVnd: weeksTotal },
      );
    }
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
  for (const c of record.categories) {
    if (c.name.trim() === "") {
      add("category_name_empty", { tab: "categories", entityId: c.id, field: "name" });
    }
    if (!accountIds.has(c.bankAccountId)) {
      add(
        "category_without_account",
        { tab: "categories", entityId: c.id, field: "account" },
        { category: c.name },
      );
    }
  }
  return { ok: problems.length === 0, problems };
}
