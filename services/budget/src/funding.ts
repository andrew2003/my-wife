import type { EventEnvelope, SettingKey } from "@my-wife/contracts";
import { buildFundRequests } from "./approval";
import {
  timeZoneFrom,
  type FundingRecord,
  type SampleBudgetRecord,
  type SampleBudgetStore,
} from "./onboarding";
import { matchWindowFromSettings } from "./refund-wiring";
import { isInternalTransferPair, type PairLeg } from "./refunds";
import { matchTransferCode } from "./transfer-codes";
import { isSignedDraft } from "./signed-draft";

export interface FundingReceipt {
  direction: "in" | "out";
  amountVnd: number;
  memo: string;
}

/**
 * Pure: the transfer request a receipt funds, or undefined. It must be incoming, its memo must
 * normalize to the funding code of the request and its amount must be above zero. A receipt
 * below `requiredVnd` is recorded too (a transfer may be split); the account counts as funded
 * once its receipts add up to `requiredVnd` (`isAccountFunded`).
 */
export function matchFunding(
  receipt: FundingReceipt,
  transfers: readonly { bankAccountId: string; requiredVnd: number; memo: string }[],
) {
  if (receipt.direction !== "in") return undefined;
  const code = matchTransferCode(
    receipt.memo,
    transfers.map((t) => t.memo),
  );
  const transfer = transfers.find((t) => t.memo === code);
  if (!transfer || receipt.amountVnd <= 0) return undefined;
  return transfer;
}

/**
 * Pure: the funding, not yet tied to a sending leg, that `leg` paid from another own account
 * (same pair rule as an internal transfer).
 */
export function findFundingOfLeg(
  leg: PairLeg,
  fundings: readonly FundingRecord[],
  ownAccountIds: readonly string[],
  windowMinutes: number,
): FundingRecord | undefined {
  return fundings.find(
    (f) =>
      !f.sourceLegRef &&
      isInternalTransferPair(
        leg,
        {
          accountId: f.bankAccountId,
          direction: "in",
          amountVnd: f.amountVnd,
          occurredAt: f.occurredAt,
        },
        ownAccountIds,
        windowMinutes,
      ),
  );
}

export interface FundingDeps {
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  store: SampleBudgetStore;
  now: () => Date;
  publish: (event: EventEnvelope) => void | Promise<void>;
}

/** Publishes `cycle.opened` with a deterministic id and remembers that it went out. */
export async function announceOpened(deps: FundingDeps, record: SampleBudgetRecord) {
  const { cycle } = record;
  await deps.publish({
    id: `opened-${cycle.id}`,
    type: "cycle.opened",
    occurredAt: cycle.openedAt ?? deps.now().toISOString(),
    userId: record.userId,
    schemaVersion: 1,
    payload: { cycleId: cycle.id, sequence: cycle.sequence, firstDay: cycle.firstDay },
  } as EventEnvelope);
  await deps.store.markOpenedAnnounced(record.userId);
}

/** Opens the `awaiting_funds` cycle once every account holds its amount, and announces it. */
export async function openWhenFunded(deps: FundingDeps, userId: string): Promise<void> {
  const record = await deps.store.find(userId);
  if (record?.cycle.state !== "awaiting_funds") return;
  const transfers = buildFundRequests({
    sequence: record.cycle.sequence,
    accounts: record.accounts,
    categories: record.categories,
  });
  const timeZone = timeZoneFrom((await deps.readSettings?.(userId)) ?? {});
  const result = await deps.store.openIfFunded(
    userId,
    record.cycle.id,
    transfers,
    deps.now(),
    timeZone,
  );
  if (result !== "opened") return;
  const opened = await deps.store.find(userId);
  if (opened) await announceOpened(deps, opened);
}

/**
 * Handles `receipt.parsed` for an `awaiting_funds` cycle (spec 10 section 3). A receipt that
 * matches a fund request counts the account as funded; when every account is funded the cycle
 * becomes `running` atomically (moving a late `first_day` first) and `cycle.opened` is published
 * with a deterministic id. A
 * failed publish is retried on the next delivery, never by opening the cycle twice.
 */
export function createFundingHandler(deps: FundingDeps) {
  /** A sending leg that was held before its funding arrived must not wait for another pair. */
  const dropHeldSource = async (userId: string, at: Date) => {
    const record = await deps.store.find(userId);
    if (!record?.pendingLegs.length) return;
    const windowMinutes = matchWindowFromSettings((await deps.readSettings?.(userId)) ?? {});
    const ownIds = record.accounts.map((a) => a.id);
    for (const leg of [...record.pendingLegs]) {
      const funding = findFundingOfLeg(
        { ...leg, accountId: leg.bankAccountId },
        record.fundings,
        ownIds,
        windowMinutes,
      );
      if (funding) {
        await deps.store.settleFundingSource(userId, funding.bankTransactionRef, leg, at);
      }
    }
  };

  const fund = async (
    userId: string,
    cycle: SampleBudgetRecord["cycle"],
    categories: SampleBudgetRecord["categories"],
    accounts: SampleBudgetRecord["accounts"],
    payload: EventEnvelope<"receipt.parsed">["payload"],
  ): Promise<boolean> => {
    const transfers = buildFundRequests({ sequence: cycle.sequence, accounts, categories });
    const match = matchFunding(payload, transfers);
    if (!match) return false;
    const at = deps.now();
    await deps.store.recordFunding(
      userId,
      cycle.id,
      {
        bankAccountId: match.bankAccountId,
        bankTransactionRef: payload.bankTransactionRef,
        receiptId: payload.receiptId,
        amountVnd: payload.amountVnd,
        occurredAt: payload.occurredAt,
        memo: payload.memo,
        counterparty: payload.counterparty,
        fundingCode: match.memo,
      },
      at,
    );
    await dropHeldSource(userId, at);
    return true;
  };

  return async function onFundingReceipt(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    const record = await deps.store.find(event.userId);
    if (!record) return;
    const { cycle, nextDraft, accounts } = record;

    if (cycle.state === "running" && cycle.openedAt && !record.openedAnnounced) {
      await announceOpened(deps, record);
    }
    if (cycle.state === "awaiting_funds") {
      if (await fund(event.userId, cycle, record.categories, accounts, payload)) {
        await openWhenFunded(deps, event.userId);
      }
      return;
    }
    // Held for the signed next cycle; it opens nothing before that cycle is approved (Q-CB).
    if (nextDraft && isSignedDraft(record, nextDraft.cycle)) {
      await fund(event.userId, nextDraft.cycle, nextDraft.categories, accounts, payload);
    }
  };
}
