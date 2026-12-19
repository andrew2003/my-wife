/**
 * Rule terms per budget cycle (ADR 0127). A signed cycle reads the signed values. An unsigned one
 * reads the settings in force overlaid with the values written for the next cycle, which are kept
 * apart so that writing them never changes what the running cycle charges.
 */
import {
  RuleTermsUnlockSchema,
  SETTINGS,
  type RuleTermName,
  type RuleTerms,
  type RuleTermsUnlock,
  type SettingKey,
  type UpdateRuleTermRequest,
} from "@my-wife/contracts";

/** Settings override key of the pending values; never part of `GET /settings`. */
export const NEXT_TERMS_KEY = "internal.next_cycle_terms";

const ORDER_KEY = "penalty.want_deduction_order";
const UNLOCK_KEY = "contract.penalty_savings_unlock";

export const TERM_KEYS: Readonly<Record<RuleTermName, SettingKey>> = {
  tiers: "fault.thresholds",
  weeklyCapVnd: "penalty.weekly_cap_vnd",
  withdrawalExtraPercent: "penalty.withdrawal_extra_percent",
  cleanStreakDays: "reward.clean_streak_days",
  rewardAmountVnd: "reward.unlock_amount_vnd",
  deductionOrder: ORDER_KEY,
  unlock: UNLOCK_KEY,
};

type Unlock = { kind: "maturity_date" | "goal"; value: string };

export type CycleRef = {
  cycleId: string;
  sequence: number;
  /** The `want` categories of the cycle in their own order. */
  wants: { id: string; originId: string }[];
};

/** What `budget` knows about the current and drafted cycle (`GET /internal/rule-context`). */
export type RuleContext = {
  current: CycleRef | null;
  next: CycleRef | null;
  /** First ancestor of every category id; it survives the copy into a cycle and a code edit. */
  categoryOrigins: Record<string, string>;
  penaltySavingsUnlock?: Unlock;
};

/** What `rules` stored when a cycle was signed (`GET /internal/signed-terms`). */
export type SignedCycleTerms = {
  thresholds: RuleTerms["tiers"];
  weeklyCapVnd: number;
  penaltySavingsUnlock: Unlock;
  /** Null for a contract signed before these were stored. */
  terms: {
    wantDeductionOrder: readonly string[];
    withdrawalExtraPercent: number;
    cleanStreakDays: number;
    unlockAmountVnd: number;
  } | null;
};

/** Per key: the value and the sequence of the draft it was written for. */
export type PendingTerms = Partial<Record<SettingKey, { value: unknown; sequence: number }>>;

type Values = Record<string, unknown>;

/** The pending values that a signature of the cycle with this sequence takes. */
export function pendingFor(pending: PendingTerms, sequence: number): [SettingKey, unknown][] {
  return (Object.entries(pending) as [SettingKey, { value: unknown; sequence: number }][])
    .filter(([, entry]) => entry.sequence <= sequence)
    .map(([key, entry]) => [key, entry.value]);
}

/**
 * Pure: the listed categories, and only those, as ids of `cycle` (MW-074). Empty keeps "derive
 * from the want list". Removed categories are dropped.
 */
function orderIds(listedOrigins: readonly string[], cycle: CycleRef): string[] {
  return listedOrigins.flatMap((origin) => {
    const found = cycle.wants.find((w) => w.originId === origin);
    return found ? [found.id] : [];
  });
}

/**
 * Pure: a chosen order with the `want` categories added after the current cycle appended, in their
 * own order (MW-552). A category of the current cycle that is not listed was left out on purpose.
 * An empty order stays empty: it already stands for the whole want list.
 */
function withAdded(chosen: readonly string[], cycle: CycleRef, current: CycleRef | null): string[] {
  if (chosen.length === 0 || !current || current.cycleId === cycle.cycleId) return [...chosen];
  const known = new Set([...chosen, ...current.wants.map((w) => w.originId)]);
  return [...chosen, ...cycle.wants.map((w) => w.originId).filter((origin) => !known.has(origin))];
}

/** Pure: the settings the signature of `cycle` stores, from the settings in force and pending. */
export function signingValues(
  live: Values,
  pending: PendingTerms,
  cycle: CycleRef,
  context: Pick<RuleContext, "current" | "categoryOrigins">,
): Values {
  const values = { ...live };
  let origins = (live[ORDER_KEY] as string[]).flatMap((id) => context.categoryOrigins[id] ?? []);
  for (const [key, value] of pendingFor(pending, cycle.sequence)) {
    if (key === ORDER_KEY) origins = value as string[];
    else values[key] = value;
  }
  values[ORDER_KEY] = orderIds(withAdded(origins, cycle, context.current), cycle);
  return values;
}

/**
 * Pure: true when the signed order is the order in force with categories added to it, and nothing
 * else moved. Ids are compared by origin, because they are new in every cycle.
 */
export function extendsOrder(
  live: readonly string[],
  signed: readonly string[],
  categoryOrigins: RuleContext["categoryOrigins"],
): boolean {
  const originsOf = (ids: readonly string[]) => ids.flatMap((id) => categoryOrigins[id] ?? []);
  const before = originsOf(live);
  const after = originsOf(signed);
  if (before.length === 0 || after.every((origin) => before.includes(origin))) return false;
  const kept = before.filter((origin) => after.includes(origin));
  return after.filter((origin) => before.includes(origin)).join() === kept.join();
}

function fromStoredUnlock(unlock: Unlock | undefined): RuleTermsUnlock | null {
  if (!unlock) return null;
  const parsed = RuleTermsUnlockSchema.safeParse(
    unlock.kind === "goal"
      ? { kind: "goal", amountVnd: Number(unlock.value) }
      : { kind: "maturity_date", date: unlock.value },
  );
  return parsed.success ? parsed.data : null;
}

function fromSettingUnlock(
  setting: (typeof SETTINGS)[typeof UNLOCK_KEY]["default"],
  fallback: Unlock | undefined,
): RuleTermsUnlock | null {
  if (typeof setting === "string") return fromStoredUnlock(fallback);
  return "date" in setting
    ? { kind: "maturity_date", date: setting.date }
    : { kind: "goal", amountVnd: setting.goalAmountVnd };
}

/** Pure: the terms of an unsigned cycle. */
export function pendingView(
  values: Values,
  cycle: CycleRef | null,
  defaultUnlock: Unlock | undefined,
): RuleTerms {
  const order = values[ORDER_KEY] as string[];
  const wants = cycle?.wants.map((w) => w.id) ?? [];
  return {
    tiers: values["fault.thresholds"] as RuleTerms["tiers"],
    weeklyCapVnd: values["penalty.weekly_cap_vnd"] as number,
    withdrawalExtraPercent: values["penalty.withdrawal_extra_percent"] as number,
    cleanStreakDays: values["reward.clean_streak_days"] as number,
    rewardAmountVnd: values["reward.unlock_amount_vnd"] as number,
    deductionOrder: order.length > 0 ? order : wants,
    unlock: fromSettingUnlock(values[UNLOCK_KEY] as never, defaultUnlock),
  };
}

/** Pure: the terms of a signed cycle; `values` fill what an old contract never stored. */
export function signedView(signed: SignedCycleTerms, values: Values, cycle: CycleRef): RuleTerms {
  const base = pendingView(values, cycle, undefined);
  const { terms } = signed;
  const wants = cycle.wants.map((w) => w.id);
  return {
    tiers: signed.thresholds,
    weeklyCapVnd: signed.weeklyCapVnd,
    unlock: fromStoredUnlock(signed.penaltySavingsUnlock),
    withdrawalExtraPercent: terms?.withdrawalExtraPercent ?? base.withdrawalExtraPercent,
    cleanStreakDays: terms?.cleanStreakDays ?? base.cleanStreakDays,
    rewardAmountVnd: terms?.unlockAmountVnd ?? base.rewardAmountVnd,
    // What is deducted from: only the signed list, or the want list when none was signed.
    deductionOrder: !terms
      ? base.deductionOrder
      : terms.wantDeductionOrder.length === 0
        ? wants
        : terms.wantDeductionOrder.filter((id) => wants.includes(id)),
  };
}

/**
 * Pure: the value to keep for a written term, in the shape of its setting (the order as category
 * origins). Undefined when the order is not a list of distinct draft `want` categories.
 */
export function pendingValue(request: UpdateRuleTermRequest, next: CycleRef): unknown {
  if (request.term === "unlock") {
    const unlock = request.value;
    return unlock.kind === "goal" ? { goalAmountVnd: unlock.amountVnd } : { date: unlock.date };
  }
  if (request.term !== "deductionOrder") return request.value;
  if (new Set(request.value).size !== request.value.length) return undefined;
  const origins = request.value.map((id) => next.wants.find((w) => w.id === id)?.originId);
  return origins.includes(undefined) ? undefined : origins;
}

/** The setting value a signed cycle holds for a key; undefined when the contract has none. */
export function signedSettingValue(signed: SignedCycleTerms, key: SettingKey): unknown {
  const { terms } = signed;
  switch (key) {
    case "fault.thresholds":
      return signed.thresholds;
    case "penalty.weekly_cap_vnd":
      return signed.weeklyCapVnd;
    case "penalty.withdrawal_extra_percent":
      return terms?.withdrawalExtraPercent;
    case "reward.clean_streak_days":
      return terms?.cleanStreakDays;
    case "reward.unlock_amount_vnd":
      return terms?.unlockAmountVnd;
    case ORDER_KEY:
      return terms ? [...terms.wantDeductionOrder] : undefined;
    default: {
      const unlock = fromStoredUnlock(signed.penaltySavingsUnlock);
      if (!unlock) return undefined;
      return unlock.kind === "goal" ? { goalAmountVnd: unlock.amountVnd } : { date: unlock.date };
    }
  }
}

/** Transport limit of the internal reads, so a screen never hangs on a stuck service. */
const READ_TIMEOUT_MS = 3_000;

type ReaderOptions = { fetch?: typeof fetch };

async function readData(url: string, userId: string, fetchFn: typeof fetch): Promise<unknown> {
  const res = await fetchFn(url, {
    headers: { "x-user-id": userId },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  const body = res.ok ? ((await res.json()) as { data?: unknown }) : undefined;
  if (body?.data === undefined) throw new Error(`internal read failed (${res.status})`);
  return body.data;
}

/** URLs are read per request, so the dev runner can pass services that start later. */
export function createRuleContextReader(options: ReaderOptions & { budgetUrl: () => string }) {
  return async (userId: string): Promise<RuleContext> =>
    (await readData(
      `${options.budgetUrl()}/internal/rule-context`,
      userId,
      options.fetch ?? fetch,
    )) as RuleContext;
}

export function createSignedTermsReader(options: ReaderOptions & { rulesUrl: () => string }) {
  return async (userId: string, cycleId: string): Promise<SignedCycleTerms | null> =>
    (await readData(
      `${options.rulesUrl()}/internal/signed-terms?cycleId=${encodeURIComponent(cycleId)}`,
      userId,
      options.fetch ?? fetch,
    )) as SignedCycleTerms | null;
}
