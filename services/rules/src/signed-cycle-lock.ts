import {
  classifyRuleChange,
  computeEffectiveFrom,
  type EffectiveScope,
  type RuleChangeDirection,
  type Weekday,
} from "./rule-change";

/**
 * The rewards and penalties section of a contract: tiers, cap, deduction order and reward.
 * These cannot be edited at all while the cycle is signed.
 */
const LOCKED_KEYS: ReadonlySet<string> = new Set([
  "fault.thresholds",
  "penalty.weekly_cap_vnd",
  "penalty.want_deduction_order",
  "penalty.overspend_percent",
  "penalty.need_overspend_mode",
  "penalty.withdrawal_extra_percent",
  "reward.clean_streak_days",
  "reward.unlock_amount_vnd",
]);

export function isRewardPenaltyKey(key: string): boolean {
  return LOCKED_KEYS.has(key);
}

/** Routines are never tied to the cycle: a loosening change always waits for the next week. */
export function isRoutineKey(key: string): boolean {
  return key.startsWith("routine.");
}

export type CommitmentEditInput = {
  key: string;
  from: unknown;
  to: unknown;
  /** True while the user's open cycle has a signed contract. */
  signedCycle: boolean;
  /** Start of the next cycle; the instant a refused edit is offered for. */
  cycleEndsAt?: string;
  /** From `loosening.effective_from`. */
  scope: EffectiveScope;
  timeZone: string;
  weekStartDay: Weekday;
};

export type CommitmentEditDecision =
  | {
      outcome: "refused";
      reason: "signed_cycle_locked";
      offeredFor: "next_cycle";
      effectiveFrom: string;
    }
  | { outcome: "accepted"; direction: RuleChangeDirection; effectiveFrom: string };

/** Decides whether an edit applies now, later, or is refused and offered for the next cycle. */
export function decideCommitmentEdit(
  input: CommitmentEditInput,
  now: Date,
): CommitmentEditDecision {
  if (input.signedCycle && isRewardPenaltyKey(input.key)) {
    // Tightening is refused too: the signed section is immutable.
    return {
      outcome: "refused",
      reason: "signed_cycle_locked",
      offeredFor: "next_cycle",
      effectiveFrom: input.cycleEndsAt ?? now.toISOString(),
    };
  }
  const direction = classifyRuleChange(input.key, input.from, input.to);
  const routine = isRoutineKey(input.key);
  const effectiveFrom = computeEffectiveFrom(
    {
      direction,
      scope: routine ? "next_week" : input.scope,
      timeZone: input.timeZone,
      weekStartDay: input.weekStartDay,
      nextCycleStartsAt: routine ? undefined : input.cycleEndsAt,
      looseningLockedUntil:
        !routine && input.signedCycle && input.cycleEndsAt ? input.cycleEndsAt : undefined,
    },
    now,
  ).toISOString();
  return { outcome: "accepted", direction, effectiveFrom };
}
