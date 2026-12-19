import type { BudgetSheetCycle, CycleWriteRequest } from "@my-wife/contracts";
import { buildWeekLimits, capManualWeekLimit, type CyclePlan } from "./cycle-plan";
import { weekIndexIn } from "./cycle-week";
import type { SampleBudgetRecord } from "./onboarding";
import { isSignedDraft, signedAtOf } from "./signed-draft";

const DAY_MS = 86_400_000;

/** Pure: the last day of a cycle that starts on `firstDay` and lasts `weeks` weeks. */
export function cycleLastDay(firstDay: string, weeks: number): string {
  return new Date(Date.parse(`${firstDay}T00:00:00.000Z`) + (7 * weeks - 1) * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * The plan of a record. An older record has none: it gets the even split of the sum of its
 * category amounts, which is what the plan-less model always did.
 */
export function planOf(record: SampleBudgetRecord, roundingVnd: number): CyclePlan {
  if (record.plan) return record.plan;
  const totalVnd = record.categories.reduce((sum, c) => sum + c.cycleLimitVnd, 0);
  return {
    totalVnd,
    weekSplit: "even",
    weekLimitsVnd: buildWeekLimits({
      totalVnd,
      weeks: record.cycle.weeks,
      roundingVnd,
      weekSplit: "even",
    }),
  };
}

/** Pure: the cycle section of the budget sheet at `now` (ADR 0099). */
export function buildCycleSection(
  record: SampleBudgetRecord,
  now: Date,
  roundingVnd: number,
  timeZone?: string,
): BudgetSheetCycle {
  const { cycle } = record;
  const plan = planOf(record, roundingVnd);
  const signedAt = signedAtOf(record, cycle.id);
  return {
    ...(signedAt ? { signedAt } : {}),
    id: cycle.id,
    state: cycle.state,
    firstDay: cycle.firstDay,
    lastDay: cycleLastDay(cycle.firstDay, cycle.weeks),
    weeks: cycle.weeks,
    weekIndex: cycle.state === "running" ? weekIndexIn(record, now, timeZone) : null,
    totalVnd: plan.totalVnd,
    weekSplit: plan.weekSplit,
    weekLimitsVnd: [...plan.weekLimitsVnd],
  };
}

/**
 * Plan fields change only while a cycle is an unsigned draft or waits for funds (Q-0033, Q-CC,
 * spec 10).
 */
export const planIsLocked = (
  record: Pick<SampleBudgetRecord, "cycle"> & Partial<Pick<SampleBudgetRecord, "signedContracts">>,
): boolean =>
  isSignedDraft(record, record.cycle) ||
  record.cycle.state === "running" ||
  record.cycle.state === "closing" ||
  record.cycle.state === "closed";

export type CycleWriteResult =
  | {
      ok: true;
      plan: CyclePlan;
      stored: number | CyclePlan["weekSplit"];
      capped: boolean;
      requested: number | CyclePlan["weekSplit"] | null;
    }
  | { ok: false; error: "budget.week_split_not_manual" | "budget.week_not_found" };

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/**
 * Pure: applies one cycle write to a plan. The service, never the web, decides the cap:
 * a hand-entered week limit is capped by what is left of the total after all other weeks
 * (`capManualWeekLimit`); an even split is rebuilt by `buildWeekLimits` with the rounding setting.
 */
export function applyCycleWrite(
  plan: CyclePlan,
  roundingVnd: number,
  req: CycleWriteRequest,
): CycleWriteResult {
  const weeks = plan.weekLimitsVnd.length;
  const even = (totalVnd: number) =>
    buildWeekLimits({ totalVnd, weeks, roundingVnd, weekSplit: "even" });

  if (req.field === "totalVnd") {
    if (plan.weekSplit === "even") {
      return done({ ...plan, totalVnd: req.value, weekLimitsVnd: even(req.value) }, req.value);
    }
    // Hand-entered limits stay, but never add up to more than the new total: cut from the last.
    const limits: number[] = [];
    for (const limit of plan.weekLimitsVnd) {
      limits.push(
        // Cutting from the last week: each week yields only to the ones before it.
        capManualWeekLimit({ totalVnd: req.value, otherLimitsVnd: limits, enteredVnd: limit }),
      );
    }
    return done({ ...plan, totalVnd: req.value, weekLimitsVnd: limits }, req.value);
  }
  if (req.field === "weekSplit") {
    const weekLimitsVnd = req.value === "even" ? even(plan.totalVnd) : [...plan.weekLimitsVnd];
    return done({ ...plan, weekSplit: req.value, weekLimitsVnd }, req.value);
  }
  if (plan.weekSplit !== "manual") return { ok: false, error: "budget.week_split_not_manual" };
  if (req.weekIndex > weeks) return { ok: false, error: "budget.week_not_found" };
  const index = req.weekIndex - 1;
  const limits = [...plan.weekLimitsVnd];
  if (req.field === "weekLimitVnd") {
    const stored = capManualWeekLimit({
      totalVnd: plan.totalVnd,
      otherLimitsVnd: limits.filter((_, i) => i !== index),
      enteredVnd: req.value,
    });
    limits[index] = stored;
    return done({ ...plan, weekLimitsVnd: limits }, stored, req.value);
  }
  // moveRest: what is left of the total goes to the chosen week.
  const rest = Math.max(0, plan.totalVnd - sum(limits));
  limits[index] = limits[index]! + rest;
  return done({ ...plan, weekLimitsVnd: limits }, limits[index]!, null, false);
}

function done(
  plan: CyclePlan,
  stored: number | CyclePlan["weekSplit"],
  requested: number | CyclePlan["weekSplit"] | null = stored,
  compare = true,
): CycleWriteResult {
  return { ok: true, plan, stored, capped: compare && requested !== stored, requested };
}
