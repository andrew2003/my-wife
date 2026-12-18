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

/**
 * Handles `receipt.parsed` for an `awaiting_funds` cycle (spec 10 section 3). A receipt that
 * matches a fund request counts the account as funded; when every account is funded the cycle
 * becomes `running` atomically (moving a late `first_day` first) and `cycle.opened` is published
 * with a deterministic id. A
 * failed publish is retried on the next delivery, never by opening the cycle twice.
 */
export function createFundingHandler(deps: FundingDeps) {
  const announce = async (record: SampleBudgetRecord) => {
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
  };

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

  return async function onFundingReceipt(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    let record = await deps.store.find(event.userId);
    if (!record) return;

    if (record.cycle.state === "running" && record.cycle.openedAt && !record.openedAnnounced) {
      await announce(record);
      return;
    }
    if (record.cycle.state !== "awaiting_funds") return;

    const transfers = buildFundRequests({
      sequence: record.cycle.sequence,
      accounts: record.accounts,
      categories: record.categories,
    });
    const match = matchFunding(payload, transfers);
    if (!match) return;

    const at = deps.now();
    await deps.store.recordFunding(
      event.userId,
      record.cycle.id,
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
    await dropHeldSource(event.userId, at);
    const timeZone = timeZoneFrom((await deps.readSettings?.(event.userId)) ?? {});
    const result = await deps.store.openIfFunded(
      event.userId,
      record.cycle.id,
      transfers,
      at,
      timeZone,
    );
    if (result !== "opened") return;
    record = await deps.store.find(event.userId);
    if (record) await announce(record);
  };
}
