import {
  SETTINGS,
  type BudgetCategory,
  type EventEnvelope,
  type Locale,
  type SettingKey,
} from "@my-wife/contracts";
import { classifyBankEvent, UNCLASSIFIED_SHORT_CODE } from "./bank-events";
import { t } from "./i18n";
import { cashDeadlineHoursFromSettings } from "./bank-event-wiring";
import { isForeignCardReceipt } from "./foreign-card";
import { createDeadlineAllocation } from "./deadline-allocation";
import { heldReceiptOf } from "./held-receipts";
import { questionDeadlineFromSettings } from "./quiet-deadline";
import { reversedVnd } from "./reversals";
import { isInternalTransferPair, parseInternalTransferMemo } from "./refunds";
import { matchWindowFromSettings } from "./refund-wiring";
import {
  announceLateOverspends,
  endedCycleFor,
  endedViewOf,
  hasEndedCycle,
  isEndedCycle,
  lateSpendOptions,
} from "./late-spend";
import { timeZoneFrom, type SampleBudgetRecord, type SampleBudgetStore } from "./onboarding";
import {
  getCategoryBalances,
  isGapSpend,
  type CategoryBalance,
  type TransactionRecord,
} from "./transactions";

/**
 * The facts of an unknown receipt that `budget` needs to book it. `receipt.unknown` carries only
 * the receipt id, so these come from ingest through `readReceipt` (see docs/decisions.md).
 */
export interface UnknownReceipt {
  bankTransactionRef: string;
  bankAccountHint: string;
  direction: "in" | "out";
  amountVnd: number;
  occurredAt: string;
  memo: string;
  counterparty: string | null;
}

/** Unknown spend opened as an anomaly (spec 10 section 7); money moves only on the answer. */
export interface AnomalyRecord {
  id: string;
  kind: "unknown_receipt";
  receiptId: string;
  cycleId: string;
  questionId: string;
  expiresAt: string;
  receipt: UnknownReceipt;
  state: "open" | "resolved";
  resolvedCategoryId: string | null;
  transactionId: string | null;
  /** False until `anomaly.opened` and `ask.budget_category` were published. */
  openedAnnounced: boolean;
  /** False until the resolution events were published. */
  resolvedAnnounced: boolean;
  /** True when the deadline booked it instead of an answer (spec 10 section 7). */
  resolvedByDeadline?: boolean;
  /** The category the user chose while it could not be booked yet; the job books it first. */
  answeredCategoryId?: string;
  /**
   * Set when its mail arrived after its cycle had left `running`: `cycleId` is that ended cycle,
   * and booking it also recomputes its weeks and surplus (spec 10 section 8).
   */
  lateBooking?: true;
  /**
   * Set for a late foreign card payment or cash withdrawal read by a known template: what the
   * booked transaction keeps of it. Absent for an unknown purchase.
   */
  bookAs?: Pick<TransactionRecord, "transactionType" | "currency" | "foreignAmountMinor">;
  /** Set when it was closed without booking: it must not, or can no longer, be booked. */
  closedReason?: CloseReason;
}

/** Why no reply can book an open anomaly. */
export type UnbookableReason =
  "test_receipt" | "already_booked" | "earlier_cycle" | "cycle_not_running";

/** Why an anomaly was closed without booking; a rejected read can be replied to but not booked. */
export type CloseReason = UnbookableReason | "receipt_rejected";

/** Outcome of answering an unknown expense; only `booked` changed the ledger. */
export type AnswerResult =
  | { status: "booked"; categoryId: string; transactionId: string }
  | {
      status:
        | "not_found"
        | "receipt_rejected"
        | "category_not_offered"
        | "already_answered"
        | "not_running";
    };

export interface UnknownSpendDeps {
  store: SampleBudgetStore;
  now: () => Date;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  /** Reads the receipt facts from ingest; undefined when it cannot be read. */
  readReceipt: (userId: string, receiptId: string) => Promise<UnknownReceipt | undefined>;
  /**
   * Whether the user rejected the read behind this receipt; asked before anything is booked, and
   * throws when it cannot be told. Without it no receipt counts as rejected.
   */
  isReceiptRejected?: (userId: string, receiptId: string) => Promise<boolean>;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /** Shared with the deadline job and the retry; see `createResolutionAnnouncer`. */
  announce?: ReturnType<typeof createResolutionAnnouncer>;
}

const HOUR_MS = 3_600_000;
export const BUDGET_SOURCE = "budget";
export const ASK_KIND = "budget_category";

const resolutionOf = (a: AnomalyRecord) =>
  a.closedReason
    ? `closed:${a.closedReason}`
    : `${a.resolvedByDeadline ? "deadline:" : ""}category:${a.resolvedCategoryId}`;

export function txnRecordedEvent(userId: string, txn: TransactionRecord): EventEnvelope {
  return {
    id: `txn-recorded-${txn.id}`,
    type: "txn.recorded",
    occurredAt: txn.occurredAt,
    userId,
    schemaVersion: 1,
    payload: {
      transactionId: txn.id,
      cycleId: txn.cycleId,
      amountVnd: txn.amountVnd,
      direction: txn.direction,
      transactionType: txn.transactionType,
      reconciliationResult: txn.reconciliationResult,
      categoryId: txn.categoryId,
      bankAccountId: txn.bankAccountId,
      memo: txn.memo,
    },
  } as EventEnvelope;
}

function bookAnomalyTransaction(
  record: SampleBudgetRecord,
  anomaly: AnomalyRecord,
  category: { id: string; bankAccountId: string },
  id: string,
): TransactionRecord {
  const receipt = anomaly.receipt;
  const hint = receipt.bankAccountHint.trim().toUpperCase();
  const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
  return {
    id,
    cycleId: anomaly.cycleId,
    receiptId: anomaly.receiptId,
    bankTransactionRef: receipt.bankTransactionRef,
    bankAccountId: account?.id ?? category.bankAccountId,
    direction: receipt.direction,
    amountVnd: receipt.amountVnd,
    occurredAt: receipt.occurredAt,
    memo: receipt.memo,
    counterparty: receipt.counterparty,
    transactionType: "unknown",
    reconciliationResult: "unknown",
    categoryId: category.id,
    ...anomaly.bookAs,
    announced: false,
  };
}

/** Pure: the categories a user can pick for unknown spend: the `variable` ones. */
export function offeredCategories<C extends { kind: string }>(categories: readonly C[]): C[] {
  return categories.filter((c) => c.kind === "variable");
}

/**
 * Pure: whether spending of the current cycle can still be settled: booked from an unknown
 * expense, or given its first category. A `closing` cycle is not closed yet (spec 10 section 3).
 */
export function acceptsSettlement(state: SampleBudgetRecord["cycle"]["state"]): boolean {
  return state === "running" || state === "closing";
}

type AnomalyRecordScope = Pick<
  SampleBudgetRecord,
  "cycle" | "transactions" | "testReceiptIds" | "categories" | "pastCycles" | "cycleCloses"
>;

/**
 * Pure: the record as seen by the cycle an anomaly is booked into: the ended one for a late
 * anomaly, else the record itself.
 */
function cycleViewOf<R extends AnomalyRecordScope>(record: R, anomaly: AnomalyRecord): R {
  if (!anomaly.lateBooking) return record;
  return (endedViewOf(record as unknown as SampleBudgetRecord, anomaly.cycleId) ??
    record) as unknown as R;
}

/**
 * Pure: why a reply to this open anomaly would be refused whatever the category (the conditions
 * of `resolveAnomaly`): it is a test check receipt, its bank reference is already booked, it is
 * from another cycle, or the cycle is neither running nor closing. A late anomaly is booked to its
 * ended cycle whatever the current one does. Undefined when a reply can book it.
 */
export function unbookableReason(
  record: AnomalyRecordScope,
  anomaly: AnomalyRecord,
): UnbookableReason | undefined {
  if (record.testReceiptIds?.includes(anomaly.receiptId)) return "test_receipt";
  const ref = anomaly.receipt.bankTransactionRef;
  if (record.transactions.some((t) => t.bankTransactionRef === ref)) return "already_booked";
  if (anomaly.lateBooking) {
    const ended = isEndedCycle(record as SampleBudgetRecord, anomaly.cycleId);
    return ended ? undefined : "earlier_cycle";
  }
  if (anomaly.cycleId !== record.cycle.id) return "earlier_cycle";
  return acceptsSettlement(record.cycle.state) ? undefined : "cycle_not_running";
}

/** Pure: the categories an answer to this open anomaly would book; none when it is unbookable. */
export function answerableCategories(record: AnomalyRecordScope, anomaly: AnomalyRecord) {
  if (unbookableReason(record, anomaly)) return [];
  return offeredCategories(cycleViewOf(record, anomaly).categories);
}

/**
 * Pure: the open unknown expenses of the current cycle that are not booked yet, one for each bank
 * reference (the first opened), so they can be added to the spending totals without counting money
 * twice.
 */
export function unbookedUnknownExpenses(
  record: Pick<SampleBudgetRecord, "cycle" | "transactions" | "anomalies">,
): AnomalyRecord[] {
  const counted = new Set(record.transactions.map((t) => t.bankTransactionRef));
  return record.anomalies.filter((a) => {
    const ref = a.receipt.bankTransactionRef;
    if (a.state !== "open" || a.cycleId !== record.cycle.id || counted.has(ref)) return false;
    counted.add(ref);
    return true;
  });
}

/**
 * Pure: the first `want` category (by `wantOrder`) whose remaining balance covers the amount,
 * else the first `want` category; undefined when the user has none (spec 10 section 7).
 */
export function pickWantCategory<
  C extends { id: string; priority: string; wantOrder: number | null },
>(categories: readonly C[], balances: readonly CategoryBalance[], amountVnd: number) {
  const wants = categories
    .filter((c) => c.priority === "want")
    .sort(
      (a, b) => (a.wantOrder ?? Number.MAX_SAFE_INTEGER) - (b.wantOrder ?? Number.MAX_SAFE_INTEGER),
    );
  const room = (c: C) =>
    (balances.find((b) => b.categoryId === c.id)?.balanceVnd ?? 0) >= amountVnd;
  return wants.find(room) ?? wants[0];
}

/**
 * Publishes what the netting of reversals of a purchase left owed (`txn.recorded` of a reversal
 * and `income.recorded` of its income), each marked once sent. Ids are deterministic, so a retry
 * after a failed publish never duplicates an event.
 */
async function announceReversals(
  deps: Pick<UnknownSpendDeps, "store" | "publish">,
  userId: string,
  purchaseRef: string,
): Promise<void> {
  const record = await deps.store.find(userId);
  if (!record) return;
  const owedTxns = record.transactions.filter(
    (t) => t.reversalOfRef === purchaseRef && !t.announced,
  );
  for (const txn of owedTxns) {
    await deps.publish(txnRecordedEvent(userId, txn));
    await deps.store.markTransactionAnnounced(userId, txn.id);
  }
  const ids = new Set(
    record.transactions.filter((t) => t.reversalOfRef === purchaseRef).map((t) => t.id),
  );
  for (const entry of record.incomePool) {
    if (entry.announced || !entry.sourceTransactionId || !ids.has(entry.sourceTransactionId)) {
      continue;
    }
    await deps.publish({
      id: `income-recorded-${entry.id}`,
      type: "income.recorded",
      occurredAt: entry.receivedAt,
      userId,
      schemaVersion: 1,
      payload: { entryId: entry.id, amountVnd: entry.amountVnd, payer: entry.payer },
    } as EventEnvelope);
    await deps.store.markIncomeAnnounced(userId, entry.id);
  }
}

/**
 * Publishes the events still owed by a resolved anomaly: `txn.recorded` (when it booked money),
 * then `anomaly.resolved`, each marked once sent. A call that overlaps a running one for the same
 * anomaly joins it, so the web answer and the retry never send the same event side by side.
 */
export function createResolutionAnnouncer(
  deps: Pick<UnknownSpendDeps, "store" | "publish">,
): (userId: string, anomalyId: string, at: Date) => Promise<void> {
  const running = new Map<string, Promise<void>>();

  const send = async (userId: string, anomalyId: string, at: Date) => {
    const record = await deps.store.find(userId);
    const a = record?.anomalies.find((x) => x.id === anomalyId);
    if (!record || !a || a.state !== "resolved" || a.resolvedAnnounced) return;
    const txn = record.transactions.find((t) => t.id === a.transactionId);
    // Also a booking into a week that had closed while its cycle was still running.
    const owedBefore = record.overspends?.some((o) => o.cycleId === txn?.cycleId && !o.announced);
    if (txn && (a.lateBooking || owedBefore)) {
      await announceLateOverspends(deps, userId, txn.cycleId, at);
      // Another sender may hold one of them: stay owed until all are out.
      const owed = (await deps.store.find(userId))?.overspends.some(
        (o) => o.cycleId === txn.cycleId && !o.announced,
      );
      if (owed) return;
    }
    if (txn && !txn.announced) {
      await deps.publish(txnRecordedEvent(userId, txn));
      await deps.store.markTransactionAnnounced(userId, txn.id);
    }
    await deps.publish({
      id: `anomaly-resolved-${a.id}`,
      type: "anomaly.resolved",
      occurredAt: at.toISOString(),
      userId,
      schemaVersion: 1,
      payload: { anomalyId: a.id, resolution: resolutionOf(a) },
    } as EventEnvelope);
    await deps.store.markAnomalyResolvedAnnounced(userId, a.id);
  };

  return (userId, anomalyId, at) => {
    const key = JSON.stringify([userId, anomalyId]);
    let sending = running.get(key);
    if (!sending) {
      sending = send(userId, anomalyId, at).finally(() => running.delete(key));
      running.set(key, sending);
    }
    return sending;
  };
}

/**
 * Sends the events owed by every resolved anomaly, however it was resolved. A failure leaves that
 * anomaly owed for the next run and does not stop the others.
 */
export function createOwedResolutionRetry(deps: {
  store: SampleBudgetStore;
  announce: ReturnType<typeof createResolutionAnnouncer>;
  onError: (err: unknown, anomalyId: string) => void;
}) {
  return async (now: Date): Promise<void> => {
    for (const { userId, anomalyId } of await deps.store.listOwedResolutions()) {
      try {
        await deps.announce(userId, anomalyId, now);
      } catch (err) {
        deps.onError(err, anomalyId);
      }
    }
  };
}

export interface UnknownDeadlineDeps {
  store: SampleBudgetStore;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  isReceiptRejected?: UnknownSpendDeps["isReceiptRejected"];
  /** Shared with the answer handlers so one anomaly is never announced twice at once. */
  announce?: ReturnType<typeof createResolutionAnnouncer>;
  /** Used to book a late anomaly into its ended cycle. */
  readSettings?: UnknownSpendDeps["readSettings"];
  /** Language of the name of the `unclassified` category; defaults to `en`. */
  locale?: Locale;
}

/**
 * Pure: the system category for unresolved spend when the user has no `want` category: the one
 * already there (by short code), else a new fund category with no limit, so it never causes an
 * overspend penalty (spec 10 section 7).
 */
export function unclassifiedCategory(
  record: Pick<SampleBudgetRecord, "categories" | "accounts">,
  anomalyAccountHint: string,
  newId: string,
  locale: Locale,
): { category: BudgetCategory; create: boolean } | undefined {
  const found = record.categories.find((c) => c.shortCode === UNCLASSIFIED_SHORT_CODE);
  if (found) return { category: found, create: false };
  const hint = anomalyAccountHint.trim().toUpperCase();
  const account =
    record.accounts.find((a) => a.code.toUpperCase() === hint) ??
    record.accounts.find((a) => a.kind === "spending");
  if (!account) return undefined;
  return {
    create: true,
    category: {
      id: newId,
      name: t("budget.category.unclassified", locale),
      shortCode: UNCLASSIFIED_SHORT_CODE,
      priority: "fund",
      kind: "variable",
      countsTowardSurplus: false,
      bankAccountId: account.id,
      cycleLimitVnd: 0,
      wantOrder: null,
    },
  };
}

/**
 * Books every open unknown-spend anomaly of the user whose answer deadline (`expiresAt`, set from
 * `budget.unknown_deadline_hours` when it was opened, or from the end of quiet hours if it was
 * asked in them) has passed, into the first `want` category
 * with room. Time is a parameter. It resolves the anomaly like an answer would (audit record, then
 * `txn.recorded` and `anomaly.resolved` with resolution `deadline:category:<id>`, which tells the
 * user); a failed publish is retried by the next run. With no `want` category the visible
 * system category `unclassified` takes it (created once, a fund category that never penalises).
 * An anomaly with a kept answer (its reply came while the read could not be checked) is booked
 * into the chosen category as soon as the check succeeds, whatever its deadline.
 * An anomaly whose read the user rejected is closed instead (`closed:receipt_rejected`). One that
 * cannot be checked stays open and the run fails after the others are done.
 * Then every open anomaly that no reply can book is closed without booking, whatever its
 * deadline, with an audit record and `anomaly.resolved` with resolution `closed:<reason>`.
 * Last, cash withdrawals and foreign card payments read on time and past their deadline without a
 * category are booked too (`createDeadlineAllocation`).
 */
export function createUnknownDeadlineJob(deps: UnknownDeadlineDeps) {
  const announce = deps.announce ?? createResolutionAnnouncer(deps);
  const allocate = createDeadlineAllocation(deps, lateSpendOptions);

  async function run(userId: string, now: Date): Promise<{ booked: number }> {
    const due = ((await deps.store.find(userId))?.anomalies ?? []).filter(
      (a) =>
        a.state === "open" &&
        (a.answeredCategoryId !== undefined || Date.parse(a.expiresAt) <= now.getTime()),
    );
    let booked = 0;
    let unchecked: { err: unknown } | undefined;
    for (const { id } of due) {
      // Read again for each one: the booking before it changes the balances the rule looks at.
      const record = await deps.store.find(userId);
      const anomaly = record?.anomalies.find((a) => a.id === id);
      if (!record || anomaly?.state !== "open" || unbookableReason(record, anomaly)) continue;
      let rejected: boolean | undefined;
      try {
        rejected = await deps.isReceiptRejected?.(userId, anomaly.receiptId);
      } catch (err) {
        unchecked = { err };
        continue;
      }
      if (rejected) {
        await deps.store.closeAnomaly(userId, anomaly.id, now, "receipt_rejected");
        continue;
      }
      const view = cycleViewOf(record, anomaly);
      const chosen = offeredCategories(view.categories).find(
        (c) => c.id === anomaly.answeredCategoryId,
      );
      // A choice that is no longer offered counts as no answer.
      const expired = Date.parse(anomaly.expiresAt) <= now.getTime();
      let category: { id: string; bankAccountId: string } | undefined =
        chosen ??
        (expired
          ? pickWantCategory(
              view.categories,
              getCategoryBalances(view),
              anomaly.receipt.amountVnd -
                reversedVnd(record, anomaly.cycleId, anomaly.receipt.bankTransactionRef),
            )
          : undefined);
      // No `want` category: the visible `unclassified` fallback (spec 10 section 7). An ended
      // cycle keeps its snapshot, so a late anomaly still waits.
      let create: BudgetCategory | undefined;
      if (!category && expired && !anomaly.lateBooking) {
        const fallback = unclassifiedCategory(
          record,
          anomaly.receipt.bankAccountHint,
          deps.newId(),
          deps.locale ?? "en",
        );
        category = fallback?.category;
        if (fallback?.create) create = fallback.category;
      }
      if (!category) continue;
      const txn = bookAnomalyTransaction(record, anomaly, category, deps.newId());
      const result = await deps.store.resolveAnomaly(
        userId,
        anomaly.id,
        category.id,
        txn,
        now,
        chosen ? "answer" : "deadline",
        lateSpendOptions((await deps.readSettings?.(userId)) ?? {}),
        create,
      );
      if (result === "resolved") booked += 1;
    }
    // After booking, so a duplicate of an expense booked just now is closed in the same run.
    for (const anomaly of (await deps.store.find(userId))?.anomalies ?? []) {
      if (anomaly.state === "open") await deps.store.closeAnomaly(userId, anomaly.id, now);
    }
    // Also owed events of an earlier run whose publish failed.
    const fresh = await deps.store.find(userId);
    for (const a of fresh?.anomalies ?? []) {
      if (a.state !== "resolved" || a.resolvedAnnounced) continue;
      if (!a.resolvedByDeadline && !a.closedReason && !a.answeredCategoryId) continue;
      await announce(userId, a.id, now);
    }
    booked += (await allocate(userId, now)).booked;
    if (unchecked) throw unchecked.err;
    return { booked };
  }
  return { run };
}

/**
 * Runs the deadline job for every user who has work for it. The ledger is the only state, so a
 * run after a restart catches up and a repeated run books nothing again. One user's failure is
 * reported and does not stop the others; what is still owed goes out on the next run.
 */
export function createUnknownDeadlineSweep(deps: {
  store: Pick<SampleBudgetStore, "listUnknownDeadlineUsers">;
  run: (userId: string, now: Date) => Promise<unknown>;
  onError: (err: unknown, userId: string) => void;
}) {
  return async (now: Date): Promise<void> => {
    for (const userId of await deps.store.listUnknownDeadlineUsers()) {
      try {
        await deps.run(userId, now);
      } catch (err) {
        deps.onError(err, userId);
      }
    }
  };
}

/**
 * Handles `receipt.unknown` and the answer to its question (`notify.reply_received` or the web
 * route).
 *
 * Opening stores one anomaly per receipt, then publishes `anomaly.opened` (inbox only, carrying
 * the question for reference) and `ask.budget_category` (the only chat question), both with
 * deterministic ids. Nothing is booked before the answer. A chat answer is accepted only from the
 * `budget` source; any answer only for a known open anomaly of the user and only when the value is
 * one of the offered categories; it books the transaction and resolves the anomaly atomically, once. A failed
 * publish is retried by the next delivery of the same event.
 */
/** Cycle funding memo, `MW-F-C<sequence>-<accountCode>` (spec 10 section 4). */
const FUNDING_MEMO = /\bMW-F-C\d+-[A-Za-z0-9]+\b/i;

/**
 * Pure: whether an outgoing leg only moves the user's own money, so it is never category spend.
 * It is when its memo carries a funding code or names two declared own accounts, or when a held
 * incoming leg or funding of another own account pairs with it (same amount, inside the window).
 * Memo text is matched as data against fixed patterns.
 */
export function isOwnAccountOutLeg(
  record: SampleBudgetRecord,
  receipt: UnknownReceipt,
  windowMinutes: number,
): boolean {
  if (FUNDING_MEMO.test(receipt.memo)) return true;
  const codes = new Set(record.accounts.map((a) => a.code.toUpperCase()));
  const named = parseInternalTransferMemo(receipt.memo);
  if (named && named.from !== named.to && codes.has(named.from) && codes.has(named.to)) return true;
  const hint = receipt.bankAccountHint.trim().toUpperCase();
  const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
  if (!account) return false;
  const ownIds = record.accounts.map((a) => a.id);
  const out = {
    accountId: account.id,
    direction: "out" as const,
    amountVnd: receipt.amountVnd,
    occurredAt: receipt.occurredAt,
  };
  const incoming = [
    ...record.pendingLegs.filter((l) => l.direction === "in"),
    ...record.fundings.map((f) => ({ ...f, direction: "in" as const })),
  ];
  return incoming.some((i) =>
    isInternalTransferPair(
      out,
      {
        accountId: i.bankAccountId,
        direction: "in",
        amountVnd: i.amountVnd,
        occurredAt: i.occurredAt,
      },
      ownIds,
      windowMinutes,
    ),
  );
}

export function createUnknownSpendHandlers(deps: UnknownSpendDeps) {
  const offered = (record: SampleBudgetRecord, a: AnomalyRecord) =>
    offeredCategories(cycleViewOf(record, a).categories);
  const announce = deps.announce ?? createResolutionAnnouncer(deps);

  const announceOpened = async (userId: string, record: SampleBudgetRecord, a: AnomalyRecord) => {
    const question = {
      questionId: a.questionId,
      kind: ASK_KIND,
      subjectRef: `anomaly:${a.id}`,
      // Category names are user data (already localized at creation), used as labels.
      options: offered(record, a).map((c) => ({ value: c.id, labelKey: c.name })),
      expiresAt: a.expiresAt,
      params: {
        amountVnd: a.receipt.amountVnd,
        occurredAt: a.receipt.occurredAt,
        anomalyId: a.id,
      },
    };
    await deps.publish({
      id: `anomaly-opened-${a.id}`,
      type: "anomaly.opened",
      occurredAt: deps.now().toISOString(),
      userId,
      schemaVersion: 1,
      payload: { anomalyId: a.id, kind: a.kind, subjectRef: `receipt:${a.receiptId}`, question },
    } as EventEnvelope);
    await deps.publish({
      id: `ask-budget-category-${a.id}`,
      type: "ask.budget_category",
      occurredAt: deps.now().toISOString(),
      userId,
      schemaVersion: 1,
      payload: question,
    } as EventEnvelope);
    await deps.store.markAnomalyOpenedAnnounced(userId, a.id);
  };

  const keep = async (
    userId: string,
    record: SampleBudgetRecord,
    receiptId: string,
    facts?: UnknownReceipt,
  ) => {
    const at = deps.now();
    await deps.store.holdReceipt(userId, heldReceiptOf(record, receiptId, at, facts), at);
  };

  async function onReceiptUnknown(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.unknown") return;
    const { payload } = event as EventEnvelope<"receipt.unknown">;
    const record = await deps.store.find(event.userId);
    if (!record || record.testReceiptIds?.includes(payload.receiptId)) return;
    const running = record.cycle.state === "running";
    // One bank reference opens at most one question, whichever receipt carries it.
    let anomaly = record.anomalies.find((a) => a.receiptId === payload.receiptId);
    if (!anomaly) {
      // Kept without reading its facts: no cycle can take it.
      if (!running && !hasEndedCycle(record)) {
        await keep(event.userId, record, payload.receiptId);
        return;
      }
      let receipt: UnknownReceipt | undefined;
      try {
        receipt = await deps.readReceipt(event.userId, payload.receiptId);
      } catch (err) {
        // Listed at once; the redelivery asks again, as it may belong to an ended cycle.
        if (!running) await keep(event.userId, record, payload.receiptId);
        throw err;
      }
      if (!receipt || receipt.direction !== "out" || receipt.amountVnd <= 0) {
        if (!running) await keep(event.userId, record, payload.receiptId);
        return;
      }
      // Booked before this delivery (another mail, or a confirmed read): nothing to ask.
      const ref = receipt.bankTransactionRef;
      if (record.transactions.some((t) => t.bankTransactionRef === ref)) return;
      if (record.anomalies.some((a) => a.receipt.bankTransactionRef === ref)) return;
      // An own-account or funding leg is not spend: no category question, nothing booked.
      const settings = (await deps.readSettings?.(event.userId)) ?? {};
      if (isOwnAccountOutLeg(record, receipt, matchWindowFromSettings(settings))) return;
      const opened = await open(event.userId, record, payload.receiptId, receipt);
      if (!opened) return;
      anomaly = opened;
    } else if (!running && unbookableReason(record, anomaly)) {
      return;
    }
    // Also for a duplicate: a first delivery whose publish failed leaves events owed.
    if (anomaly.state === "open" && !anomaly.openedAnnounced) {
      const current = (await deps.store.find(event.userId)) ?? record;
      await announceOpened(event.userId, current, anomaly);
    }
    if (anomaly.state === "open") {
      await announceReversals(deps, event.userId, anomaly.receipt.bankTransactionRef);
    }
  }

  /**
   * Opens the question for an unknown purchase: in the ended cycle it was made in, else in the
   * running cycle. Otherwise, or from before the running cycle opened, the receipt is only kept
   * and undefined is returned.
   */
  async function open(
    userId: string,
    record: SampleBudgetRecord,
    receiptId: string,
    receipt: UnknownReceipt,
    bookAs?: AnomalyRecord["bookAs"],
  ): Promise<AnomalyRecord | undefined> {
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const ended = endedCycleFor(record, receipt.occurredAt, timeZoneFrom(settings));
    const running = record.cycle.state === "running";
    // Asking about gap spending would put it into this cycle.
    if (!ended && (!running || isGapSpend(record.cycle, receipt))) {
      await keep(userId, record, receiptId, running ? receipt : undefined);
      return undefined;
    }
    const raw = settings["budget.unknown_deadline_hours"];
    const hours =
      bookAs?.transactionType === "cash_withdrawal"
        ? cashDeadlineHoursFromSettings(settings)
        : Number.isSafeInteger(raw) && (raw as number) > 0
          ? (raw as number)
          : SETTINGS["budget.unknown_deadline_hours"].default;
    const at = deps.now();
    const id = deps.newId();
    const opened = await deps.store.openAnomaly(
      userId,
      {
        id,
        kind: "unknown_receipt",
        receiptId,
        cycleId: ended?.cycle.id ?? record.cycle.id,
        questionId: `q-${id}`,
        expiresAt: questionDeadlineFromSettings(
          settings,
          at,
          new Date(at.getTime() + hours * HOUR_MS),
          hours,
        ),
        receipt,
        state: "open",
        resolvedCategoryId: null,
        transactionId: null,
        openedAnnounced: false,
        resolvedAnnounced: false,
        ...(ended ? { lateBooking: true as const } : {}),
        ...(bookAs ? { bookAs } : {}),
      },
      at,
    );
    if (opened !== "not_running") return opened.anomaly;
    const current = (await deps.store.find(userId)) ?? record;
    // The cycle left `running` during this delivery: the purchase is now a late one.
    if (!ended && endedCycleFor(current, receipt.occurredAt, timeZoneFrom(settings))) {
      return open(userId, current, receiptId, receipt, bookAs);
    }
    await keep(userId, current, receiptId, receipt);
    return undefined;
  }

  /**
   * A foreign card payment or cash withdrawal of an ended cycle whose mail came late has no
   * category, so it would count in no week and no surplus. It is asked about like an unknown
   * purchase of that cycle and keeps its type (spec 10 sections 5, 7 and 8). Runs after the
   * coded and planned rules, which win.
   */
  async function onLateCardOrCash(event: EventEnvelope): Promise<void> {
    if (event.type !== "receipt.parsed") return;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    if (payload.direction !== "out" || payload.amountVnd <= 0) return;
    const record = await deps.store.find(event.userId);
    if (!record || !hasEndedCycle(record)) return;
    if (record.testReceiptIds?.includes(payload.receiptId)) return;
    const ref = payload.bankTransactionRef;
    if (record.transactions.some((t) => t.bankTransactionRef === ref)) return;

    let anomaly = record.anomalies.find(
      (a) => a.receiptId === payload.receiptId || a.receipt.bankTransactionRef === ref,
    );
    if (!anomaly) {
      const found = classifyBankEvent(payload);
      // A bank fee has its own category and is booked at once (see `createBankEventHandler`).
      if (found === "bank_fee" || (!found && !isForeignCardReceipt(payload))) return;
      const hint = payload.bankAccountHint.trim().toUpperCase();
      if (!record.accounts.some((a) => a.code.toUpperCase() === hint)) return;
      const settings = (await deps.readSettings?.(event.userId)) ?? {};
      if (!endedCycleFor(record, payload.occurredAt, timeZoneFrom(settings))) return;
      const receipt: UnknownReceipt = {
        bankTransactionRef: ref,
        bankAccountHint: payload.bankAccountHint,
        direction: payload.direction,
        amountVnd: payload.amountVnd,
        occurredAt: payload.occurredAt,
        memo: payload.memo,
        counterparty: payload.counterparty,
      };
      anomaly = await open(event.userId, record, payload.receiptId, receipt, {
        transactionType: found ?? "foreign_card",
        ...(found ? {} : { currency: payload.currency.toUpperCase() }),
        ...(found || payload.foreignAmountMinor === undefined
          ? {}
          : { foreignAmountMinor: payload.foreignAmountMinor }),
      });
    }
    // Also for a redelivery: a first one whose publish failed leaves the question owed.
    if (anomaly?.bookAs && anomaly.state === "open" && !anomaly.openedAnnounced) {
      const current = (await deps.store.find(event.userId)) ?? record;
      await announceOpened(event.userId, current, anomaly);
    }
  }

  /** When the check fails, the choice is kept for the deadline job: a chat reply comes once. */
  async function isRejected(userId: string, anomaly: AnomalyRecord, categoryId: string) {
    try {
      return await deps.isReceiptRejected?.(userId, anomaly.receiptId);
    } catch (err) {
      const record = await deps.store.find(userId);
      if (record && offered(record, anomaly).some((c) => c.id === categoryId)) {
        await deps.store.recordAnomalyAnswer(userId, anomaly.id, categoryId, deps.now());
      }
      throw err;
    }
  }

  /**
   * The one booking rule of an answer, shared by the chat reply and the web route. A resolved
   * anomaly is never booked again, but events still owed by an earlier failed publish go out.
   */
  async function answer(
    userId: string,
    anomalyId: string,
    categoryId: string,
  ): Promise<AnswerResult> {
    const record = await deps.store.find(userId);
    const anomaly = record?.anomalies.find((a) => a.id === anomalyId);
    if (!record || !anomaly) return { status: "not_found" };

    let booked: AnswerResult | undefined;
    if (anomaly.state === "open") {
      // Checked before the category: whatever the reply says, a rejected read is never booked.
      if (await isRejected(userId, anomaly, categoryId)) {
        await deps.store.closeAnomaly(userId, anomaly.id, deps.now(), "receipt_rejected");
        await announce(userId, anomaly.id, deps.now());
        return { status: "receipt_rejected" };
      }
      const category = offered(record, anomaly).find((c) => c.id === categoryId);
      if (!category) return { status: "category_not_offered" };
      const txn = bookAnomalyTransaction(record, anomaly, category, deps.newId());
      const result = await deps.store.resolveAnomaly(
        userId,
        anomaly.id,
        category.id,
        txn,
        deps.now(),
        "answer",
        lateSpendOptions((await deps.readSettings?.(userId)) ?? {}),
      );
      if (result === "not_found" || result === "not_running") return { status: result };
      if (result === "resolved") {
        booked = { status: "booked", categoryId: category.id, transactionId: txn.id };
      }
    }
    await announce(userId, anomaly.id, deps.now());
    return booked ?? { status: "already_answered" };
  }

  async function onReplyReceived(event: EventEnvelope): Promise<void> {
    if (event.type !== "notify.reply_received") return;
    const { payload } = event as EventEnvelope<"notify.reply_received">;
    if (payload.sourceService !== BUDGET_SOURCE || payload.kind !== ASK_KIND) return;
    const record = await deps.store.find(event.userId);
    const anomaly = record?.anomalies.find((a) => a.questionId === payload.questionId);
    if (anomaly) await answer(event.userId, anomaly.id, payload.value);
  }

  return { onReceiptUnknown, onLateCardOrCash, onReplyReceived, answer };
}
