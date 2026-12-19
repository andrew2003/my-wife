/**
 * Reads the rule terms of a cycle from identity (ADR 0127) for the plan checks. The values are
 * not held to the contract's limits: reporting a bad one is what the checks are for.
 */
import type { PenaltyThreshold, RuleTerms, RuleTermsCycle } from "@my-wife/contracts";

/** The part of the rule terms the plan checks read. */
export type CheckedRuleTerms = Pick<
  RuleTerms,
  "tiers" | "weeklyCapVnd" | "cleanStreakDays" | "rewardAmountVnd" | "unlock"
>;

const isNumber = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);

const isTier = (v: unknown): v is PenaltyThreshold => {
  const tier = v as Partial<PenaltyThreshold> | null;
  return isNumber(tier?.points) && isNumber(tier?.amountVnd);
};

function isChecked(v: unknown): v is CheckedRuleTerms {
  const terms = v as Partial<CheckedRuleTerms> | null | undefined;
  return (
    !!terms &&
    Array.isArray(terms.tiers) &&
    terms.tiers.every(isTier) &&
    isNumber(terms.weeklyCapVnd) &&
    isNumber(terms.cleanStreakDays) &&
    isNumber(terms.rewardAmountVnd) &&
    typeof terms.unlock === "object"
  );
}

/** Transport limit, so the sheet never hangs on a stuck service. */
const READ_TIMEOUT_MS = 3_000;

/** Throws when identity cannot be read: the checks never pass a plan on a guess. */
export function createRuleTermsReader(opts: {
  identityUrl: string | (() => string);
  fetchFn?: typeof fetch;
}): (userId: string, cycle: RuleTermsCycle) => Promise<CheckedRuleTerms> {
  const doFetch = opts.fetchFn ?? fetch;
  return async (userId, cycle) => {
    const base = typeof opts.identityUrl === "function" ? opts.identityUrl() : opts.identityUrl;
    const res = await doFetch(`${base}/settings/rule-terms?cycle=${cycle}`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`identity answered ${res.status}`);
    const body = (await res.json()) as { data?: { terms?: unknown } };
    const terms = body.data?.terms;
    if (!isChecked(terms)) throw new Error("identity answered unexpected rule terms");
    return terms;
  };
}
