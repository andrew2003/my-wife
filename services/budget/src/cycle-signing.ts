/**
 * The guarded signature of a budget cycle (spec 60-web section 7, MW-545). `rules` stores the
 * contract; before that it asks budget here, which refuses a plan with problems or an unconfirmed
 * bank account and locks the draft until the contract is stored. A signed draft is then approved
 * as soon as the previous cycle is closed. Time is a parameter.
 */
import type { AccountUnconfirmedDetails, EventEnvelope, SettingKey } from "@my-wife/contracts";
import { createCycleApprover } from "./approval";
import { claimEarlyFundings, owedEarlyFundings } from "./early-funding";
import { announceOpened, openWhenFunded } from "./funding";
import { nextDraftView } from "./next-cycle-sheet";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { validatePlan, validateRuleTerms, type PlanProblem } from "./plan-checks";
import type { CheckedRuleTerms } from "./rule-terms-reader";
import { isSignedDraft, signatureOf } from "./signed-draft";

/** How long a draft stays locked when `rules` never reports the end of a signature. */
export const SIGNING_LOCK_MS = 60_000;

export type SignRefusal =
  | { code: "budget.cycle_not_found"; details?: undefined }
  | { code: "budget.terms_unavailable"; details?: undefined }
  | { code: "budget.plan_invalid"; details: { problems: PlanProblem[] } }
  | { code: "budget.account_unconfirmed"; details: AccountUnconfirmedDetails };

/**
 * Pure: why a draft must not be signed. Unconfirmed bank mail has its own refusal, which also
 * covers accounts that hold only a zero amount, as the approval does.
 */
export function signRefusal(
  draft: SampleBudgetRecord,
  terms: CheckedRuleTerms | undefined,
): SignRefusal | undefined {
  const problems = [
    ...validatePlan(draft).problems.filter((p) => p.code !== "account_mail_unconfirmed"),
    ...(terms ? validateRuleTerms(terms) : []),
  ];
  if (problems.length > 0) return { code: "budget.plan_invalid", details: { problems } };
  const holding = new Set(draft.categories.map((c) => c.bankAccountId));
  const accountIds = draft.accounts
    .filter((a) => holding.has(a.id) && !a.emailNotificationsConfirmed)
    .map((a) => a.id);
  return accountIds.length > 0
    ? { code: "budget.account_unconfirmed", details: { accountIds } }
    : undefined;
}

export interface CycleSigningDeps {
  store: SampleBudgetStore;
  now: () => Date;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  readRuleTerms?: (userId: string, cycle: "current" | "next") => Promise<CheckedRuleTerms>;
  warn?: (message: string, fields: Record<string, unknown>) => void;
  /** Runs after money was recorded as funding, as it changes what the accounts should hold. */
  onClaimed?: (userId: string) => Promise<unknown>;
}

export function createCycleSigning(deps: CycleSigningDeps) {
  /**
   * Before a contract is stored. Undefined means it may be: a draft is then locked until
   * `end`. A user with no budget, and a cycle already approved, have no plan left to check.
   */
  async function begin(userId: string, cycleId: string): Promise<SignRefusal | undefined> {
    const found = await deps.store.find(userId);
    if (!found) return undefined;
    const which =
      found.cycle.id === cycleId
        ? "current"
        : found.nextDraft?.cycle.id === cycleId
          ? "next"
          : undefined;
    if (!which) {
      const past =
        found.previousCycle?.id === cycleId ||
        found.pastCycles?.some((p) => p.cycle.id === cycleId);
      return past ? undefined : { code: "budget.cycle_not_found" };
    }
    if (which === "current" && found.cycle.state !== "draft") return undefined;

    // Locked first, then read: nothing can change between the check and the signature.
    const until = new Date(deps.now().getTime() + SIGNING_LOCK_MS).toISOString();
    await deps.store.startSigning(userId, cycleId, until);
    let allowed = false;
    try {
      const record = await deps.store.find(userId);
      const draft = record && (which === "next" ? nextDraftView(record) : record);
      if (!draft || draft.cycle.id !== cycleId) return { code: "budget.cycle_not_found" };
      let terms: CheckedRuleTerms | undefined;
      try {
        terms = await deps.readRuleTerms?.(userId, which);
      } catch (err) {
        deps.warn?.("rule terms unavailable", { error: (err as Error).message });
        return { code: "budget.terms_unavailable" };
      }
      const refusal = signRefusal(draft, terms);
      allowed = !refusal;
      return refusal;
    } finally {
      if (!allowed) await deps.store.endSigning(userId, cycleId, undefined);
    }
  }

  /** Money that arrived before the signature counts now (MW-550). */
  async function claim(userId: string): Promise<void> {
    if (await claimEarlyFundings(deps, userId)) await deps.onClaimed?.(userId);
  }

  async function settleNow(userId: string): Promise<void> {
    await claim(userId);
    const record = await deps.store.find(userId);
    if (!record) return;
    const { cycle, nextDraft } = record;
    // The close of the previous cycle is told before the next one asks for its money.
    const closeTold = record.cycleCloses.every(
      (c) => c.cycleId !== cycle.id || (c.surplusAnnounced && c.cycleAnnounced),
    );
    const due = isSignedDraft(record, cycle)
      ? cycle
      : cycle.state === "closed" && closeTold && nextDraft && isSignedDraft(record, nextDraft.cycle)
        ? nextDraft.cycle
        : cycle.state === "awaiting_funds" && !record.fundsAnnounced
          ? cycle
          : undefined;
    const commitmentId =
      due &&
      (due.state === "awaiting_funds" ? due.commitmentId : signatureOf(record, due.id)?.contractId);
    if (due && commitmentId) {
      const approve = createCycleApprover(deps);
      const result = await approve({ userId, cycleId: due.id, commitmentId });
      if (!result.ok) {
        deps.warn?.("signed cycle not approved", { code: result.error.code });
        return;
      }
    }
    // The approval may just have made the cycle await its money.
    await claim(userId);
    const after = await deps.store.find(userId);
    if (!after?.fundings.some((f) => f.cycleId === after.cycle.id)) return;
    // Money sent early (Q-CB) may already cover the approved cycle.
    if (after.cycle.state === "awaiting_funds") await openWhenFunded(deps, userId);
    else if (after.cycle.state === "running" && after.cycle.openedAt && !after.openedAnnounced) {
      await announceOpened(deps, after);
    }
  }

  // One settlement per user at a time, so two triggers never announce the same step twice.
  const tails = new Map<string, Promise<unknown>>();
  function settle(userId: string): Promise<void> {
    const next = (tails.get(userId) ?? Promise.resolve()).then(() => settleNow(userId));
    const tail = next.catch(() => undefined);
    tails.set(userId, tail);
    void tail.then(() => {
      if (tails.get(userId) === tail) tails.delete(userId);
    });
    return next;
  }

  /** Settles only when a receipt that was just kept turns out to be owed as funding. */
  async function settleEarly(userId: string): Promise<void> {
    const record = await deps.store.find(userId);
    if (record && owedEarlyFundings(record).length > 0) await settle(userId);
  }

  /** After `rules` stored the contract, or gave up (`contract` undefined). */
  async function end(
    userId: string,
    cycleId: string,
    contract: { id: string; signedAt: string } | undefined,
  ): Promise<void> {
    await deps.store.endSigning(userId, cycleId, contract);
    if (!contract) return;
    // The signature stands whatever happens here; the next run tries again.
    await settle(userId).catch((err: unknown) =>
      deps.warn?.("signed cycle not settled", { error: (err as Error).message }),
    );
  }

  /** Every signed cycle that still waits for its approval or opening. */
  async function settleAll(): Promise<void> {
    for (const userId of await deps.store.listSettleUsers()) {
      try {
        await settle(userId);
      } catch (err) {
        deps.warn?.("signed cycle not settled", { error: (err as Error).message });
      }
    }
  }

  return { begin, end, settle, settleEarly, settleAll };
}
