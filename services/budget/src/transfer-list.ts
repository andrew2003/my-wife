import type { PlannedItem } from "@my-wife/contracts";
import type { SampleBudgetRecord } from "./onboarding";
import { toleranceVnd, type ToleranceSettings } from "./reconciliation";
import { buildTransferQr, type TransferQrOptions } from "./transfer-qr";

export interface BankDestination {
  bankBin: string;
  accountNumber: string;
}

export interface PlannedTransferRow {
  plannedItemId: string;
  categoryId: string;
  bankAccountId: string;
  accountName: string;
  number: number;
  amountVnd: number;
  /** Allowed difference in whole VND for the transfer to count as matched. */
  toleranceVnd: number;
  transferCode: string;
  status: PlannedItem["status"];
  /** VietQR payload; absent when matched, nothing to pay or no bank destination is known. */
  qrPayload?: string;
}

/** A plan is signed when a `contract.signed` event of this cycle was received. */
export const isPlanSigned = (record: SampleBudgetRecord): boolean =>
  record.signedContracts.some((c) => c.cycleId === record.cycle.id);

/**
 * Pure (spec 10 section 4): one row per planned transfer of the cycle with its transfer code,
 * tolerance and VietQR payload. The bot never moves money; the user scans the QR in the banking
 * app. An item whose QR cannot be built (memo too long, bad bank data) keeps its row without a QR.
 */
export function buildPlannedTransferList(
  record: SampleBudgetRecord,
  destinations: ReadonlyMap<string, BankDestination>,
  tolerance: ToleranceSettings,
  qrOptions?: TransferQrOptions,
): PlannedTransferRow[] {
  const rows: PlannedTransferRow[] = [];
  for (const item of record.plannedItems) {
    const category = record.categories.find((c) => c.id === item.categoryId);
    const account = record.accounts.find((a) => a.id === category?.bankAccountId);
    if (!category || !account) continue;
    const destination = destinations.get(account.id);
    const row: PlannedTransferRow = {
      plannedItemId: item.id,
      categoryId: category.id,
      bankAccountId: account.id,
      accountName: account.name,
      number: item.number,
      amountVnd: item.amountVnd,
      toleranceVnd: toleranceVnd(item.amountVnd, tolerance),
      transferCode: item.transferCode,
      status: item.status,
    };
    if (destination && item.status === "planned" && item.amountVnd > 0) {
      try {
        row.qrPayload = buildTransferQr(
          { ...destination, amountVnd: item.amountVnd, memo: item.transferCode },
          qrOptions,
        );
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
    rows.push(row);
  }
  return rows;
}
