import { buildWeeklyLimitPlan } from "./weekly-plan";

/** Setting `budget.week_split`: how the cycle total is spread over the weeks. */
export type WeekSplit = "even" | "manual";

/** The settings `budget.week_split` values. */
export const WEEK_SPLITS = ["even", "manual"] as const;

/** The cycle plan (spec 10 section 2): a total and the limit of each week; integer VND. */
export interface CyclePlan {
  totalVnd: number;
  weekSplit: WeekSplit;
  /** One entry per week; sums to `totalVnd`. */
  weekLimitsVnd: number[];
}

export interface WeekLimitsInput {
  totalVnd: number;
  weeks: number;
  /** Setting budget.weekly_limit_rounding_vnd; passed in, never hard-coded. */
  roundingVnd: number;
  weekSplit: WeekSplit;
  /** Hand-entered week limits; read only when `weekSplit` is `manual`. */
  manualLimitsVnd?: readonly number[];
}

const isVnd = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/**
 * Week limits of the cycle total. `even`: computed, rounded down to `roundingVnd`, the remainder
 * in the last week. `manual`: the hand-entered limits, which must be one per week and sum to the
 * total. Throws a RangeError for input that breaks these rules.
 */
export function buildWeekLimits(input: WeekLimitsInput): number[] {
  const { totalVnd, weeks, roundingVnd, weekSplit, manualLimitsVnd } = input;
  if (!isVnd(totalVnd)) throw new RangeError("totalVnd must be a non-negative integer");
  if (weekSplit === "even") {
    return buildWeeklyLimitPlan({ cycleLimitVnd: totalVnd, weeks, roundingVnd });
  }
  if (!manualLimitsVnd || manualLimitsVnd.length !== weeks) {
    throw new RangeError("manual week limits need one entry per week");
  }
  if (!manualLimitsVnd.every(isVnd)) {
    throw new RangeError("manual week limits must be non-negative integers");
  }
  const sum = manualLimitsVnd.reduce((a, b) => a + b, 0);
  if (sum !== totalVnd) throw new RangeError("manual week limits must sum to the cycle total");
  return [...manualLimitsVnd];
}

/**
 * Caps one hand-entered week limit by what is left of the cycle total after the other weeks
 * (spec 10 section 2; BudgetSheet artboard). A negative entry becomes 0.
 */
export function capManualWeekLimit(input: {
  totalVnd: number;
  otherLimitsVnd: readonly number[];
  enteredVnd: number;
}): number {
  const used = input.otherLimitsVnd.reduce((a, b) => a + b, 0);
  const left = Math.max(0, input.totalVnd - used);
  return Math.min(Math.max(0, input.enteredVnd), left);
}

/**
 * Weekly limits of one category from its single cycle amount. `even`: the cycle limit over the
 * weeks. `manual`: `cycleLimit * weekLimit / cycleTotal` rounded down to `roundingVnd`, the last
 * week taking the remainder so the limits sum to the cycle limit (spec 10 section 2). A zero
 * total has no shares, so it falls back to the even split.
 */
export function deriveCategoryWeeklyLimits(input: {
  cycleLimitVnd: number;
  plan: CyclePlan;
  roundingVnd: number;
}): number[] {
  const { cycleLimitVnd, plan, roundingVnd } = input;
  const weeks = plan.weekLimitsVnd.length;
  if (plan.weekSplit === "even" || plan.totalVnd === 0) {
    return buildWeeklyLimitPlan({ cycleLimitVnd, weeks, roundingVnd });
  }
  if (!isVnd(cycleLimitVnd)) throw new RangeError("cycleLimitVnd must be a non-negative integer");
  if (!Number.isSafeInteger(roundingVnd) || roundingVnd < 1) {
    throw new RangeError("roundingVnd must be a positive integer");
  }
  const total = BigInt(plan.totalVnd);
  const step = BigInt(roundingVnd);
  const limits: number[] = [];
  let assigned = 0;
  for (let i = 0; i < weeks - 1; i++) {
    const raw = (BigInt(cycleLimitVnd) * BigInt(plan.weekLimitsVnd[i]!)) / total;
    const share = Number((raw / step) * step);
    limits.push(share);
    assigned += share;
  }
  limits.push(cycleLimitVnd - assigned);
  return limits;
}

/**
 * Weekly limits of a category for a stored cycle. A record without a plan (older data) is split
 * evenly, which is what the plan-less model always did.
 */
export function weeklyLimitsForRecord(
  record: { cycle: { weeks: number }; plan?: CyclePlan },
  cycleLimitVnd: number,
  roundingVnd: number,
): number[] {
  const plan: CyclePlan = record.plan ?? {
    totalVnd: 0,
    weekSplit: "even",
    weekLimitsVnd: Array.from({ length: record.cycle.weeks }, () => 0),
  };
  return deriveCategoryWeeklyLimits({ cycleLimitVnd, plan, roundingVnd });
}
