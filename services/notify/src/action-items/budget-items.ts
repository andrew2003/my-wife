/**
 * The action items (spec 31 section 4) read from the routes of `budget`: the open anomalies and
 * uncategorised payments of the overview, and the unconfirmed transfers of a cycle that awaits
 * its funds (ADR 0144). A resolved fact is no longer in either answer. The unsigned commitment of
 * the next cycle is read from the budget sheet (ADR 0146).
 */
import {
  BudgetFundingResponseSchema,
  BudgetOverviewResponseSchema,
  BudgetSheetResponseSchema,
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

const DAY_MS = 86_400_000;

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The instant the local day begins in the zone. */
function startOfDay(day: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const offset = (at: number) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
    const { year, month, day: date, hour, minute, second } = parts;
    return Date.parse(`${year}-${month}-${date}T${hour}:${minute}:${second}Z`) - at;
  };
  const wall = Date.parse(`${day}T00:00:00Z`);
  // Twice: the offset at the guess may differ from the one at the result around a clock change.
  return new Date(wall - offset(wall - offset(wall))).toISOString();
}

/** Due from the last budget week of the running cycle until the next one is signed. */
async function commitmentItems(
  overview: Overview,
  read: BudgetRead,
  timeZone: () => Promise<string>,
): Promise<ActionItemReport[]> {
  const { cycle, weekIndex } = overview;
  const near =
    cycle.state === "closing" ||
    cycle.state === "closed" ||
    (cycle.state === "running" && weekIndex >= cycle.weeks);
  if (!near) return [];
  const res = await read("/budget/sheet?cycle=next");
  const body = BudgetSheetResponseSchema.parse(await res.json());
  if (!body.ok && body.error.code !== "budget.no_next_draft") throw new Error(body.error.code);
  const next = body.ok ? body.data.cycle : undefined;
  if (next?.signedAt) return [];
  const start = addDays(cycle.firstDay, cycle.weeks * 7);
  const params = {
    fromDate: next?.firstDay ?? start,
    toDate: next?.lastDay ?? addDays(start, cycle.weeks * 7 - 1),
  };
  const link = "/budget/sheet?tab=rules&cycle=next";
  const unsigned = item("commitment_unsigned", cycle.id, params, link);
  return [{ ...unsigned, dueAt: startOfDay(start, await timeZone()) }];
}

/** The complete current set of the user; throws when it cannot be told. */
export async function readBudgetItems(
  read: BudgetRead,
  timeZone: () => Promise<string>,
): Promise<ActionItemReport[]> {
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
    ...(await commitmentItems(body.data, read, timeZone)),
  ];
}
