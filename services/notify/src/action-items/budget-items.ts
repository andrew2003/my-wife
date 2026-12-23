/**
 * The action items (spec 31 section 4) read from the routes of `budget`: the open anomalies and
 * uncategorised payments of the overview, and the unconfirmed transfers of a cycle that awaits
 * its funds (ADR 0144). A resolved fact is no longer in either answer.
 */
import {
  BudgetFundingResponseSchema,
  BudgetOverviewResponseSchema,
  type ActionItemKind,
  type ActionItemReport,
  type BudgetOverviewResponse,
} from "@my-wife/contracts";

type Overview = Extract<BudgetOverviewResponse, { ok: true }>["data"];

/** `GET` of one budget route for the user; the status is left to the caller. */
export type BudgetRead = (path: string) => Promise<Response>;

const item = (
  kind: ActionItemKind,
  ref: string,
  params: Record<string, string | number>,
  link: string,
): ActionItemReport => ({
  kind,
  ownerService: "budget",
  ref,
  title: { key: `budget.action.${kind}`, params },
  dueAt: null,
  link,
});

function anomalyItems(overview: Overview): ActionItemReport[] {
  return overview.anomalies.flatMap((a): ActionItemReport[] => {
    if (a.expense) {
      const params = { amountVnd: a.expense.amountVnd };
      const unknown = item("transaction_unassigned", a.id, params, "/anomalies");
      return [{ ...unknown, openedAt: a.expense.occurredAt }];
    }
    if (a.missingReceipt) {
      const params = { amountVnd: a.missingReceipt.gapVnd };
      const found = item("balance_mismatch", a.id, params, "/anomalies");
      return [{ ...found, openedAt: a.missingReceipt.takenAt }];
    }
    if (a.receipt) {
      const params = { amountVnd: a.receipt.amountVnd };
      const link = `/receipts/${encodeURIComponent(a.receipt.receiptId)}`;
      const waiting = item("template_confirmation", a.id, params, link);
      return [{ ...waiting, openedAt: a.receipt.occurredAt }];
    }
    return [];
  });
}

/** Cash and foreign card payments of the current cycle that are booked without a category. */
function uncategorisedItems(overview: Overview): ActionItemReport[] {
  return (
    overview.transactions
      .filter(
        (t) =>
          t.cycleId === overview.cycle.id &&
          t.categoryId === null &&
          t.direction === "out" &&
          (t.transactionType === "cash_withdrawal" || t.transactionType === "foreign_card"),
      )
      // Answered through its question in the conversation; the anomaly list does not show it.
      .map((t) => ({
        ...item("transaction_unassigned", t.id, { amountVnd: t.amountVnd }, "/inbox"),
        openedAt: t.occurredAt,
      }))
  );
}

async function fundingItems(read: BudgetRead): Promise<ActionItemReport[]> {
  const res = await read("/budget/funding");
  if (!res.ok) throw new Error(`budget answered ${res.status}`);
  const body = BudgetFundingResponseSchema.parse(await res.json());
  if (!body.ok) throw new Error(body.error.code);
  const { cycle, accounts } = body.data;
  return accounts
    .filter((a) => !a.funded && a.requiredVnd > 0)
    .map((a) =>
      item(
        "cycle_funding",
        `${cycle.id}:${a.bankAccountId}`,
        { account: a.name, amountVnd: a.requiredVnd },
        "/budget/funding",
      ),
    );
}

/** The complete current set of the user; throws when it cannot be told. */
export async function readBudgetItems(read: BudgetRead): Promise<ActionItemReport[]> {
  const res = await read("/budget/overview");
  const body = BudgetOverviewResponseSchema.parse(await res.json());
  if (!body.ok) {
    // A user without a cycle has nothing to act on.
    if (body.error.code === "budget.cycle_not_found") return [];
    throw new Error(body.error.code);
  }
  // Budget answers with unconverted rows when it cannot read a receipt from ingest; reading those
  // as the current facts would resolve or swap items.
  if (res.headers.get("x-receipt-state") === "unavailable") {
    throw new Error("budget could not read a receipt state");
  }
  return [
    ...anomalyItems(body.data),
    ...uncategorisedItems(body.data),
    ...(body.data.cycle.state === "awaiting_funds" ? await fundingItems(read) : []),
  ];
}
