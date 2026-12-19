/**
 * Which draft cycles can no longer be changed (spec 12 section 6, MW-545). A signed contract is
 * immutable, so the draft it was signed for is locked, and so is a draft whose signature is being
 * stored right now. Pure; time is a parameter.
 */
import type { SampleBudgetRecord } from "./onboarding";

type Cycle = SampleBudgetRecord["cycle"];

/** The signature of a cycle as budget learned it; the last one wins. */
export function signatureOf(
  record: Partial<Pick<SampleBudgetRecord, "signedContracts">>,
  cycleId: string,
) {
  return record.signedContracts?.filter((c) => c.cycleId === cycleId).at(-1);
}

/** When the cycle was signed; undefined when unsigned or the time was never recorded. */
export function signedAtOf(
  record: Partial<Pick<SampleBudgetRecord, "signedContracts" | "signedTimes">>,
  cycleId: string,
): string | undefined {
  const signature = signatureOf(record, cycleId);
  return signature && record.signedTimes?.[signature.contractId];
}

/** Pure: a signed draft. Later states follow their own rules (spec 10 section 3). */
export function isSignedDraft(
  record: Partial<Pick<SampleBudgetRecord, "signedContracts">>,
  cycle: Pick<Cycle, "id" | "state">,
): boolean {
  return cycle.state === "draft" && signatureOf(record, cycle.id) !== undefined;
}

/** Pure: whether the signed terms of this draft may not change at `at`. */
export function isFrozenDraft(
  record: Partial<Pick<SampleBudgetRecord, "signedContracts" | "signing">>,
  cycle: Pick<Cycle, "id" | "state">,
  at: Date,
): boolean {
  if (isSignedDraft(record, cycle)) return true;
  const { signing } = record;
  return (
    cycle.state === "draft" &&
    signing?.cycleId === cycle.id &&
    Date.parse(signing.until) > at.getTime()
  );
}
