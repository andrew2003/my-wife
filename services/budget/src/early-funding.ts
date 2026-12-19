/**
 * Money sent to a cycle before its signature (MW-550, spec 10 section 3). Until the signature the
 * receipt is kept as any other: a held leg, a held receipt or a leg of an internal transfer. Once
 * signed it also counts as funding. Nothing already booked is edited. Integer VND only; time is a
 * parameter.
 */
import type { SettingKey } from "@my-wife/contracts";
import { buildFundRequests } from "./approval";
import { matchFunding } from "./funding";
import type { FundingRecord, SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { matchWindowFromSettings } from "./refund-wiring";
import { isInternalTransferPair, parseInternalTransferMemo } from "./refunds";
import { isSignedDraft } from "./signed-draft";

type Cycle = SampleBudgetRecord["cycle"];
type Categories = SampleBudgetRecord["categories"];

interface Arrived {
  receiptId: string;
  bankTransactionRef: string;
  direction: "in" | "out";
  amountVnd: number;
  occurredAt: string;
  memo: string;
  counterparty?: string | null;
}

function requestsOf(record: SampleBudgetRecord, cycle: Cycle, categories: Categories) {
  return buildFundRequests({ sequence: cycle.sequence, accounts: record.accounts, categories });
}

/** Cycles that can take money now: the signed next draft, and a cycle awaiting its funds. */
function fundable(record: SampleBudgetRecord) {
  const { cycle, nextDraft } = record;
  return [
    ...(cycle.state === "awaiting_funds" ? [{ cycle, categories: record.categories }] : []),
    ...(nextDraft && isSignedDraft(record, nextDraft.cycle) ? [nextDraft] : []),
  ];
}

/** Every verified receipt the ledger keeps that could be money sent in. */
function arrived(record: SampleBudgetRecord): Arrived[] {
  return [
    ...record.pendingLegs,
    ...record.transactions.filter((t) => t.transactionType === "internal_transfer"),
    ...(record.heldReceipts ?? []).flatMap((h) =>
      h.confirmed && h.facts ? [{ ...h.facts, receiptId: h.receiptId }] : [],
    ),
  ];
}

/** Pure: the kept receipts that are funding of a cycle but not yet recorded as such. */
export function owedEarlyFundings(
  record: SampleBudgetRecord,
): { cycleId: string; funding: Omit<FundingRecord, "cycleId"> }[] {
  const targets = fundable(record);
  if (targets.length === 0) return [];
  const taken = new Set([
    ...record.fundings.map((f) => f.bankTransactionRef),
    // Booked as anything but incoming transfer money, it stays what it was booked as.
    ...record.transactions
      .filter((t) => t.transactionType !== "internal_transfer" || t.direction !== "in")
      .map((t) => t.bankTransactionRef),
  ]);
  const receipts = arrived(record).sort(
    (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
  );
  return targets.flatMap(({ cycle, categories }) => {
    const requests = requestsOf(record, cycle, categories);
    return receipts.flatMap((r) => {
      const match = matchFunding(r, requests);
      if (!match || taken.has(r.bankTransactionRef)) return [];
      taken.add(r.bankTransactionRef);
      return [
        {
          cycleId: cycle.id,
          funding: {
            bankAccountId: match.bankAccountId,
            bankTransactionRef: r.bankTransactionRef,
            receiptId: r.receiptId,
            amountVnd: r.amountVnd,
            occurredAt: r.occurredAt,
            memo: r.memo,
            counterparty: r.counterparty ?? null,
            fundingCode: match.memo,
          },
        },
      ];
    });
  });
}

/**
 * Pure: whether incoming money carries a funding code of the drafted next cycle, signed or not.
 * Such money is never a refund of the running cycle.
 */
export function isNextCycleMoney(
  record: Partial<Pick<SampleBudgetRecord, "nextDraft" | "accounts">>,
  receipt: { direction: "in" | "out"; amountVnd: number; memo: string },
): boolean {
  const { nextDraft, accounts } = record;
  if (!nextDraft || !accounts) return false;
  const requests = buildFundRequests({
    sequence: nextDraft.cycle.sequence,
    accounts,
    categories: nextDraft.categories,
  });
  return matchFunding(receipt, requests) !== undefined;
}

/**
 * The kept sending leg of an early funding, closest in time: a booked transfer leg when the money
 * was booked as a transfer, else a leg still held for its pair.
 */
function sourceLegOf(record: SampleBudgetRecord, funding: FundingRecord, windowMinutes: number) {
  const booked = record.transactions.some(
    (t) => t.bankTransactionRef === funding.bankTransactionRef,
  );
  const legs = booked
    ? record.transactions.filter(
        // A leg whose memo names its accounts was booked on its own.
        (t) => t.transactionType === "internal_transfer" && !parseInternalTransferMemo(t.memo),
      )
    : record.pendingLegs;
  const used = new Set(record.fundings.map((f) => f.sourceLegRef));
  const distance = (at: string) => Math.abs(Date.parse(at) - Date.parse(funding.occurredAt));
  return legs
    .filter(
      (leg) =>
        leg.direction === "out" &&
        !used.has(leg.bankTransactionRef) &&
        isInternalTransferPair(
          { ...leg, accountId: leg.bankAccountId },
          {
            accountId: funding.bankAccountId,
            direction: "in",
            amountVnd: funding.amountVnd,
            occurredAt: funding.occurredAt,
          },
          record.accounts.map((a) => a.id),
          windowMinutes,
        ),
    )
    .sort((a, b) => distance(a.occurredAt) - distance(b.occurredAt))[0];
}

export interface EarlyFundingDeps {
  store: SampleBudgetStore;
  now: () => Date;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
}

/**
 * Records the owed early fundings, each with an audit record, and ties a kept sending leg so a
 * later payment of the same amount is not taken for it. Safe to repeat. True when it recorded any.
 */
export async function claimEarlyFundings(deps: EarlyFundingDeps, userId: string): Promise<boolean> {
  const before = await deps.store.find(userId);
  if (!before) return false;
  let claimed = false;
  for (const { cycleId, funding } of owedEarlyFundings(before)) {
    const result = await deps.store.recordFunding(userId, cycleId, funding, deps.now());
    claimed ||= result === "recorded";
  }
  const record = await deps.store.find(userId);
  const targets = new Set(record ? fundable(record).map((t) => t.cycle.id) : []);
  const unpaired = record?.fundings.filter((f) => targets.has(f.cycleId) && !f.sourceLegRef);
  if (!unpaired?.length) return claimed;
  const windowMinutes = matchWindowFromSettings((await deps.readSettings?.(userId)) ?? {});
  for (const { bankTransactionRef } of unpaired) {
    const current = await deps.store.find(userId);
    const funding = current?.fundings.find((f) => f.bankTransactionRef === bankTransactionRef);
    const leg =
      current && funding && !funding.sourceLegRef && sourceLegOf(current, funding, windowMinutes);
    if (leg) await deps.store.settleFundingSource(userId, bankTransactionRef, leg, deps.now());
  }
  return claimed;
}
