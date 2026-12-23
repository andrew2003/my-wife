import { randomUUID } from "node:crypto";
import {
  SETTINGS,
  type AnomalyView,
  type BudgetCategory,
  type EventEnvelope,
  type Locale,
  type SettingKey,
} from "@my-wife/contracts";
import { BANK_FEES_SHORT_CODE } from "./bank-events";
import { bankFeesCategory } from "./bank-event-wiring";
import { unbookedHeldReceipts } from "./held-receipts";
import { GAP_REVERSAL_PREFIX } from "./gap-reversals";
import { lateSpendOptions, announceLateOverspends } from "./late-spend";
import { isUnbookedPurchase } from "./reversals";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import type { TransactionRecord } from "./transactions";
import { offeredCategories, txnRecordedEvent } from "./unknown-spend";

import {
  evaluateBalance,
  isBetween,
  type BalanceEvaluation,
  type BalanceSnapshot,
  type Movement,
} from "./balance-evaluation";

export {
  evaluateBalance,
  type BalanceSnapshot,
  type EvaluateBalanceInput,
} from "./balance-evaluation";
export type { BalanceEvaluation };
type Settings = Partial<Record<SettingKey, unknown>>;

/** Allowed gap in whole VND between the ledger and the account balance (spec 10 section 9). */
export function balanceToleranceVnd(settings: Settings): number {
  const raw = settings["budget.balance_tolerance_vnd"];
  return Number.isSafeInteger(raw) && (raw as number) >= 0
    ? (raw as number)
    : SETTINGS["budget.balance_tolerance_vnd"].default;
}

/**
 * The money of held receipts that left an account and that the ledger shows nowhere else
 * (MW-415). The bank mail explains the gap, so nothing is booked and nothing is missing. Only
 * confirmed facts count: an undecided or rejected model read, a receipt kept without facts or
 * one naming no declared account explains nothing.
 */
function heldOutflows(record: SampleBudgetRecord): Movement[] {
  return unbookedHeldReceipts(record).flatMap(({ facts, confirmed }): Movement[] => {
    if (!confirmed || !facts || facts.direction !== "out" || facts.amountVnd <= 0) return [];
    const hint = facts.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((a) => a.code.toUpperCase() === hint);
    return account ? [{ ...facts, bankAccountId: account.id }] : [];
  });
}

type UnknownOutflow = Movement & {
  receiptId: string;
  /** True when the facts came in `receipt.parsed`; an unknown read may still be rejected. */
  confirmed: boolean;
};

/**
 * The money of purchases that have a question and no booking: unknown purchases (MW-449) and late
 * card payments or cash withdrawals (MW-446). Their bank mail explains the gap. Once booked one is
 * a transaction, and a reference shown as a funding's sending leg is counted there, so both are
 * left out. One naming no declared account explains nothing.
 */
function unknownOutflows(record: SampleBudgetRecord): UnknownOutflow[] {
  return record.anomalies.flatMap((a): UnknownOutflow[] => {
    const { receipt, receiptId, bookAs } = a;
    if (!isUnbookedPurchase(a)) return [];
    const hint = receipt.bankAccountHint.trim().toUpperCase();
    const account = record.accounts.find((x) => x.code.toUpperCase() === hint);
    if (!account) return [];
    const ref = receipt.bankTransactionRef;
    const shown =
      record.transactions.some((t) => t.bankTransactionRef === ref) ||
      record.fundings.some(
        (f) => f.sourceLegRef === ref && f.sourceLeg?.bankAccountId === account.id,
      );
    if (shown) return [];
    return [{ ...receipt, bankAccountId: account.id, receiptId, confirmed: Boolean(bookAs) }];
  });
}

/**
 * What the check holds about one checked period of one account. `id` is the id of its
 * `balance.discrepancy_found`.
 */
export interface BalancePeriod {
  id: string;
  bankAccountId: string;
  takenAt: string;
  /** The outflow gap no receipt explains yet (ADR 0109); null when there is none. */
  gapVnd: number | null;
  /** Reference of the ledger entry an answer is booking for the gap. */
  bookingRef: string | null;
  /** What was last reported; null when nothing was. A closed discrepancy has no open difference. */
  report: { revision: number; openDiffVnd: number | null } | null;
}

export interface BalanceSnapshotStore {
  /** The newest snapshot of the account, if any. */
  latest(userId: string, bankAccountId: string): Promise<BalanceSnapshot | undefined>;
  /** The two newest snapshots of the account: the last period that was checked. */
  lastPeriod(
    userId: string,
    bankAccountId: string,
  ): Promise<{ previous: BalanceSnapshot; actual: BalanceSnapshot } | undefined>;
  /** The period that ended with the snapshot taken at `takenAt`, unless it is the baseline. */
  periodAt(
    userId: string,
    bankAccountId: string,
    takenAt: string,
  ): Promise<{ previous: BalanceSnapshot; actual: BalanceSnapshot } | undefined>;
  /** Every period of the account that something is held about: each one that showed a gap. */
  periods(userId: string, bankAccountId: string): Promise<BalancePeriod[]>;
  /** Appends a snapshot (append-only history) and saves its period, both or neither. */
  add(userId: string, snapshot: BalanceSnapshot, period?: BalancePeriod): Promise<void>;
  period(userId: string, id: string): Promise<BalancePeriod | undefined>;
  save(userId: string, period: BalancePeriod): Promise<void>;
  /** The periods with a gap, oldest first. */
  openGaps(userId: string): Promise<BalancePeriod[]>;
}

/** For tests, the demo and the dev runner; `main.ts` runs on the PostgreSQL store. */
export class MemoryBalanceSnapshotStore implements BalanceSnapshotStore {
  private readonly rows = new Map<string, BalanceSnapshot[]>();
  private readonly checked = new Map<string, Map<string, BalancePeriod>>();

  private sorted(userId: string, bankAccountId: string) {
    return [...(this.rows.get(`${userId}:${bankAccountId}`) ?? [])].sort(
      (a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt),
    );
  }

  async latest(userId: string, bankAccountId: string) {
    return this.sorted(userId, bankAccountId).at(-1);
  }

  async lastPeriod(userId: string, bankAccountId: string) {
    const [previous, actual] = this.sorted(userId, bankAccountId).slice(-2);
    return previous && actual ? { previous, actual } : undefined;
  }

  async periodAt(userId: string, bankAccountId: string, takenAt: string) {
    const all = this.sorted(userId, bankAccountId);
    const at = all.findIndex((s) => Date.parse(s.takenAt) === Date.parse(takenAt));
    const [previous, actual] = [all[at - 1], all[at]];
    return previous && actual ? { previous, actual } : undefined;
  }

  async periods(userId: string, bankAccountId: string) {
    return [...(this.checked.get(userId)?.values() ?? [])]
      .filter((p) => p.bankAccountId === bankAccountId)
      .map((p) => structuredClone(p));
  }

  async add(userId: string, snapshot: BalanceSnapshot, period?: BalancePeriod) {
    const key = `${userId}:${snapshot.bankAccountId}`;
    this.rows.set(key, [...(this.rows.get(key) ?? []), { ...snapshot }]);
    if (period) await this.save(userId, period);
  }

  async period(userId: string, id: string) {
    const found = this.checked.get(userId)?.get(id);
    return found && structuredClone(found);
  }

  async save(userId: string, period: BalancePeriod) {
    const own = this.checked.get(userId) ?? new Map<string, BalancePeriod>();
    this.checked.set(userId, own.set(period.id, structuredClone(period)));
  }

  async openGaps(userId: string) {
    return [...(this.checked.get(userId)?.values() ?? [])]
      .filter((p) => p.gapVnd !== null)
      .sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt))
      .map((p) => structuredClone(p));
  }
}

/**
 * Pure: the one category offered for a gap of an account (ADR 0109): the variable category of the
 * account with the most spending booked in the cycle, the first one when nothing was spent, else
 * any variable category. The bank fees category is answered on its own and never suggested. Null
 * when the cycle has no variable category.
 */
export function suggestGapCategory(
  record: Pick<SampleBudgetRecord, "categories" | "transactions">,
  bankAccountId: string,
): string | null {
  const candidates = offeredCategories(record.categories).filter(
    (c) => c.shortCode !== BANK_FEES_SHORT_CODE,
  );
  const spent = (id: string) =>
    record.transactions
      .filter((t) => t.direction === "out" && t.categoryId === id)
      .reduce((sum, t) => sum + t.amountVnd, 0);
  const pool = candidates.some((c) => c.bankAccountId === bankAccountId)
    ? candidates.filter((c) => c.bankAccountId === bankAccountId)
    : candidates;
  let best: (typeof pool)[number] | undefined;
  for (const c of pool) if (!best || spent(c.id) > spent(best.id)) best = c;
  return best?.id ?? null;
}

export type AnswerGapTarget = (
  { target: "category"; categoryId: string } | { target: "bank_fee" }
) & {
  /** The amount of the gap as the user saw it listed (ADR 0145). */
  expectedGapVnd?: number;
};

export type AnswerGapResult =
  | { status: "booked"; categoryId: string; transactionId: string; amountVnd: number }
  | { status: "not_found" | "category_not_offered" | "not_running" | "gap_changed" };

export interface BalanceCheckDeps {
  store: SampleBudgetStore;
  snapshots: BalanceSnapshotStore;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Settings>;
  /** Whether the user rejected an unknown read; throws when it cannot be told. */
  isReceiptRejected?: (userId: string, receiptId: string) => Promise<boolean>;
  newId?: () => string;
  /** The language of the name of the bank fees category when it is created. */
  locale?: Locale;
}

export interface BalanceInput {
  bankAccountId: string;
  balanceVnd: number;
  takenAt: string;
  source?: BalanceSnapshot["source"];
}

/**
 * The weekly balance check (spec 10 section 9). For each submitted balance it compares the
 * ledger with the account and emits `balance.discrepancy_found` when the gap is above
 * `budget.balance_tolerance_vnd`. The first snapshot of an account is only a baseline. A
 * snapshot not newer than the stored one is ignored, so a repeat emits once. A gap of money that
 * left the account also opens a `missing_receipt` anomaly (ADR 0109); the penalty savings rule
 * is a follow-up.
 */
export function createBalanceCheck(deps: BalanceCheckDeps) {
  /** The unknown purchases that count: a rejected read hides no gap; one reference counts once. */
  async function countedUnknownOutflows(userId: string, candidates: UnknownOutflow[]) {
    const counted = new Map<string | undefined, UnknownOutflow>();
    for (const m of candidates) {
      if (counted.has(m.bankTransactionRef)) continue;
      if (!m.confirmed && (await deps.isReceiptRejected?.(userId, m.receiptId))) continue;
      counted.set(m.bankTransactionRef, m);
    }
    return [...counted.values()];
  }

  // One balance operation per user at a time, so none saves over what another just closed.
  const tails = new Map<string, Promise<unknown>>();
  const queued = <T>(userId: string, work: () => Promise<T>): Promise<T> => {
    const next = (tails.get(userId) ?? Promise.resolve()).then(work);
    const tail = next.catch(() => undefined);
    tails.set(userId, tail);
    void tail.then(() => {
      if (tails.get(userId) === tail) tails.delete(userId);
    });
    return next;
  };

  const found = (
    userId: string,
    b: Pick<BalanceInput, "bankAccountId" | "balanceVnd" | "takenAt">,
    result: BalanceEvaluation,
    revision: number,
    now: Date,
  ) =>
    ({
      id: `${discrepancyId(b)}${revision === 0 ? "" : `-rev-${revision}`}`,
      type: "balance.discrepancy_found",
      occurredAt: now.toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        bankAccountId: b.bankAccountId,
        expectedVnd: result.expectedVnd,
        actualVnd: b.balanceVnd,
        differenceVnd: result.differenceVnd,
      },
    }) as EventEnvelope;

  /**
   * Takes back what a receipt booked since now shows an answer to have counted twice (MW-673),
   * then publishes what the reversals owe. Safe to repeat.
   */
  async function settleAnswers(userId: string, now: Date) {
    const settings = (await deps.readSettings?.(userId)) ?? {};
    await deps.store.reverseGapAnswers(userId, lateSpendOptions(settings), now);
    const record = await deps.store.find(userId);
    const reversals =
      record?.transactions.filter((t) => t.bankTransactionRef?.startsWith(GAP_REVERSAL_PREFIX)) ??
      [];
    // A recompute can also reach the next cycle, through a deduction carried into it.
    const owed = record?.overspends.filter((o) => !o.announced) ?? [];
    for (const cycleId of new Set([...reversals, ...owed].map((x) => x.cycleId))) {
      await announceLateOverspends(deps, userId, cycleId, now);
    }
    for (const txn of reversals.filter((t) => !t.announced)) {
      await deps.publish(txnRecordedEvent(userId, txn));
      await deps.store.markTransactionAnnounced(userId, txn.id);
    }
  }

  /** The period's evaluation against the ledger as it is now; `unknown` was counted earlier. */
  function evaluatePeriod(
    record: SampleBudgetRecord,
    toleranceVnd: number,
    bankAccountId: string,
    previous: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">,
    actual: Pick<BalanceSnapshot, "balanceVnd" | "takenAt">,
    unknown: readonly UnknownOutflow[],
  ) {
    // An answer or the deadline may have booked one during the awaits: it is a transaction now.
    const unbooked = new Set(unknownOutflows(record).map((m) => m.receiptId));
    return evaluateBalance({
      bankAccountId,
      previous,
      actual,
      transactions: [
        ...record.transactions,
        ...heldOutflows(record),
        ...unknown.filter((m) => unbooked.has(m.receiptId)),
      ],
      fundings: record.fundings,
      toleranceVnd,
    });
  }

  const unknownOf = async (
    userId: string,
    record: SampleBudgetRecord,
    bankAccountId: string,
    previous: Pick<BalanceSnapshot, "takenAt">,
    actual: Pick<BalanceSnapshot, "takenAt">,
  ) =>
    countedUnknownOutflows(
      userId,
      unknownOutflows(record).filter((m) =>
        isBetween(m, bankAccountId, previous.takenAt, actual.takenAt),
      ),
    );

  const toleranceOf = async (userId: string) =>
    balanceToleranceVnd((await deps.readSettings?.(userId)) ?? {});

  /** The `missing_receipt` rows of the overview. */
  async function gapAnomalies(
    userId: string,
    record: Pick<SampleBudgetRecord, "accounts" | "categories" | "transactions">,
  ): Promise<AnomalyView[]> {
    const open = await deps.snapshots.openGaps(userId);
    return open
      .filter((g) => record.accounts.some((a) => a.id === g.bankAccountId) && !isBooked(g, record))
      .map((g) => ({
        id: g.id,
        kind: "missing_receipt" as const,
        subjectRef: `account:${g.bankAccountId}`,
        missingReceipt: {
          bankAccountId: g.bankAccountId,
          gapVnd: g.gapVnd!,
          takenAt: g.takenAt,
          suggestedCategoryId: suggestGapCategory(record, g.bankAccountId),
        },
      }));
  }

  /** The balances of the gap's period, kept with the answer so a later receipt can undo it. */
  async function answeredBalances(
    userId: string,
    record: SampleBudgetRecord,
    { bankAccountId, takenAt }: BalancePeriod,
  ): Promise<Pick<TransactionRecord, "balanceGap">> {
    const snapshots = await deps.snapshots.periodAt(userId, bankAccountId, takenAt);
    if (!snapshots) return {};
    const { previous, actual } = snapshots;
    const unknown = await unknownOf(userId, record, bankAccountId, previous, actual);
    const pending = [...heldOutflows(record), ...unknown].filter((m) =>
      isBetween(m, bankAccountId, previous.takenAt, actual.takenAt),
    );
    return {
      balanceGap: {
        previousAt: previous.takenAt,
        previousVnd: previous.balanceVnd,
        actualVnd: actual.balanceVnd,
        pending: pending.map((m) => ({
          ref: m.bankTransactionRef!,
          bankAccountId,
          amountVnd: m.amountVnd,
          occurredAt: m.occurredAt,
        })),
      },
    };
  }

  /**
   * The user's answer to a gap: the ledger entry is built here from the gap held, never from the
   * request, booked to the category or to the bank fees category, and the anomaly closes. The
   * synthetic reference keeps the entry in the next balance check, so the gap is then explained.
   * A gap larger than the one the user saw is refused: the request's amount only guards, and a
   * client that sends none is held to the amount stored before this answer's recheck.
   */
  async function answerGap(
    userId: string,
    anomalyId: string,
    answer: AnswerGapTarget,
    now: Date,
  ): Promise<AnswerGapResult> {
    await settleAnswers(userId, now);
    let gap = await deps.snapshots.period(userId, anomalyId);
    let record = await deps.store.find(userId);
    const seenVnd = answer.expectedGapVnd ?? gap?.gapVnd;
    // Judged against the ledger as it is now, so money booked since the last check is not booked
    // a second time, even when the recheck after that booking failed.
    if (gap && gap.gapVnd !== null && record && !isBooked(gap, record)) {
      await recheckPeriod(userId, record, await toleranceOf(userId), gap, now);
      gap = await deps.snapshots.period(userId, anomalyId);
      record = await deps.store.find(userId);
    }
    if (!gap || gap.gapVnd === null || !record || isBooked(gap, record)) {
      return { status: "not_found" };
    }
    if (record.cycle.state !== "running") return { status: "not_running" };
    // The recheck above saved the new amount, so the list shows it.
    if (seenVnd != null && gap.gapVnd > seenVnd) return { status: "gap_changed" };
    const account = record.accounts.find((a) => a.id === gap.bankAccountId);
    if (!account) return { status: "not_found" };
    let target: { id: string; create?: BudgetCategory };
    if (answer.target === "bank_fee") {
      target = bankFeesCategory(
        record,
        record.categories,
        account,
        `bank-fees-${userId}`,
        deps.locale ?? "en",
      );
    } else {
      const chosen = offeredCategories(record.categories).find((c) => c.id === answer.categoryId);
      if (!chosen) return { status: "category_not_offered" };
      target = { id: chosen.id };
    }
    const txn: TransactionRecord = {
      id: (deps.newId ?? randomUUID)(),
      cycleId: record.cycle.id,
      receiptId: `balance-gap-${gap.id}`,
      bankTransactionRef: gapBookingRef(gap.id, gap.gapVnd, record),
      bankAccountId: gap.bankAccountId,
      direction: "out",
      amountVnd: gap.gapVnd,
      occurredAt: gap.takenAt,
      memo: "",
      counterparty: null,
      transactionType: answer.target === "bank_fee" ? "bank_fee" : "unknown",
      reconciliationResult: answer.target === "bank_fee" ? "unplanned" : "unknown",
      categoryId: target.id,
      announced: false,
      ...(await answeredBalances(userId, record, gap)),
    };
    // Marked first: if the process stops after the booking, the gap is not listed again.
    await deps.snapshots.save(userId, { ...gap, bookingRef: txn.bankTransactionRef });
    const result = await deps.store.recordTransaction(
      userId,
      record.cycle.id,
      txn,
      now,
      lateSpendOptions((await deps.readSettings?.(userId)) ?? {}),
      undefined,
      target.create,
    );
    if (result === "not_running") return { status: "not_running" };
    if (result === "duplicate") return { status: "not_found" };
    await deps.snapshots.save(userId, {
      ...gap,
      gapVnd: null,
      bookingRef: null,
      report: gap.report && { ...gap.report, openDiffVnd: null },
    });
    await announceLateOverspends(deps, userId, record.cycle.id, now);
    await deps.publish(txnRecordedEvent(userId, txn));
    await deps.store.markTransactionAnnounced(userId, txn.id);
    await deps.publish({
      id: `${gap.id}-resolved-booked`,
      type: "anomaly.resolved",
      occurredAt: now.toISOString(),
      userId,
      schemaVersion: 1,
      payload: {
        anomalyId: gap.id,
        resolution: answer.target === "bank_fee" ? "bank_fee" : `category:${target.id}`,
      },
    } as EventEnvelope);
    return {
      status: "booked",
      categoryId: target.id,
      transactionId: txn.id,
      amountVnd: txn.amountVnd,
    };
  }

  async function run(userId: string, balances: readonly BalanceInput[], now: Date) {
    await settleAnswers(userId, now);
    const record = await deps.store.find(userId);
    const toleranceVnd = await toleranceOf(userId);
    let discrepancies = 0;
    for (const b of balances) {
      if (!record?.accounts.some((a) => a.id === b.bankAccountId)) continue;
      if (!Number.isSafeInteger(b.balanceVnd) || Number.isNaN(Date.parse(b.takenAt))) continue;
      const previous = await deps.snapshots.latest(userId, b.bankAccountId);
      if (previous && Date.parse(b.takenAt) <= Date.parse(previous.takenAt)) continue;
      // Asked before the snapshot is stored: when it throws, the same balance can be sent again.
      const unknown = previous ? await unknownOf(userId, record, b.bankAccountId, previous, b) : [];
      const snapshot: BalanceSnapshot = {
        bankAccountId: b.bankAccountId,
        balanceVnd: b.balanceVnd,
        source: b.source ?? "user",
        takenAt: b.takenAt,
      };
      const result =
        previous && evaluatePeriod(record, toleranceVnd, b.bankAccountId, previous, b, unknown);
      if (!result?.exceeds) {
        await deps.snapshots.add(userId, snapshot);
        continue;
      }
      const period: BalancePeriod = {
        id: discrepancyId(b),
        bankAccountId: b.bankAccountId,
        takenAt: b.takenAt,
        gapVnd: outflowGapVnd(result),
        bookingRef: null,
        report: null,
      };
      await deps.snapshots.add(userId, snapshot, period);
      discrepancies += 1;
      await deps.publish(found(userId, b, result, 0, now));
      await deps.snapshots.save(userId, {
        ...period,
        report: { revision: 0, openDiffVnd: result.differenceVnd },
      });
    }
    return { checked: balances.length, discrepancies };
  }

  /** Evaluates one checked period again and saves and publishes what changed. */
  async function recheckPeriod(
    userId: string,
    record: SampleBudgetRecord,
    toleranceVnd: number,
    { bankAccountId, takenAt }: Pick<BalancePeriod, "bankAccountId" | "takenAt">,
    now: Date,
  ): Promise<"revised" | "resolved" | undefined> {
    const snapshots = await deps.snapshots.periodAt(userId, bankAccountId, takenAt);
    if (!snapshots) return;
    const { previous, actual } = snapshots;
    const id = discrepancyId(actual);
    const stored = await deps.snapshots.period(userId, id);
    const unknown = await unknownOf(userId, record, bankAccountId, previous, actual);
    const result = evaluatePeriod(record, toleranceVnd, bankAccountId, previous, actual, unknown);
    const next: BalancePeriod = {
      id,
      bankAccountId,
      takenAt: actual.takenAt,
      gapVnd: outflowGapVnd(result),
      bookingRef: null,
      report: stored?.report ?? null,
    };
    // The gap is saved before anything is published; the report only after.
    if (stored ? stored.gapVnd !== next.gapVnd : next.gapVnd !== null) {
      await deps.snapshots.save(userId, next);
    }
    const state = next.report;
    if (result.exceeds && result.differenceVnd !== state?.openDiffVnd) {
      const revision = state ? state.revision + 1 : 0;
      await deps.publish(found(userId, actual, result, revision, now));
      await deps.snapshots.save(userId, {
        ...next,
        report: { revision, openDiffVnd: result.differenceVnd },
      });
      return "revised";
    }
    if (!result.exceeds && state && state.openDiffVnd !== null) {
      await deps.publish({
        id: `${id}-resolved-${state.revision}`,
        type: "anomaly.resolved",
        occurredAt: now.toISOString(),
        userId,
        schemaVersion: 1,
        payload: { anomalyId: id, resolution: "ledger_explains_balance" },
      } as EventEnvelope);
      await deps.snapshots.save(userId, {
        ...next,
        report: { revision: state.revision, openDiffVnd: null },
      });
      return "resolved";
    }
  }

  /**
   * Evaluates again, after the ledger changed, the last checked period of each account and every
   * earlier one that showed a gap: a mail can arrive after the weekly check ran, even weeks later
   * (MW-346, MW-671). A gap that is now explained is closed with `anomaly.resolved`; a gap that
   * changed, or one the late mail made visible, is reported again with the new difference. Nothing
   * is published when nothing changed, so it is safe to call after every receipt.
   */
  async function recheck(userId: string, now: Date) {
    await settleAnswers(userId, now);
    const record = await deps.store.find(userId);
    if (!record) return { revised: 0, resolved: 0 };
    const toleranceVnd = await toleranceOf(userId);
    const counts = { revised: 0, resolved: 0 };
    for (const { id: bankAccountId } of record.accounts) {
      const times = new Set(
        (await deps.snapshots.periods(userId, bankAccountId)).map((p) => p.takenAt),
      );
      const last = await deps.snapshots.lastPeriod(userId, bankAccountId);
      if (last) times.add(last.actual.takenAt);
      for (const takenAt of [...times].sort((a, b) => Date.parse(a) - Date.parse(b))) {
        const period = { bankAccountId, takenAt };
        const outcome = await recheckPeriod(userId, record, toleranceVnd, period, now);
        if (outcome) counts[outcome] += 1;
      }
    }
    return counts;
  }
  return {
    /** Not queued: the reversal is one atomic step, and an answer must not wait for a check. */
    settleAnswers,
    run: (userId: string, balances: readonly BalanceInput[], now: Date) =>
      queued(userId, () => run(userId, balances, now)),
    recheck: (userId: string, now: Date) => queued(userId, () => recheck(userId, now)),
    gapAnomalies,
    answerGap: (userId: string, anomalyId: string, answer: AnswerGapTarget, now: Date) =>
      queued(userId, () => answerGap(userId, anomalyId, answer, now)),
  };
}

const discrepancyId = (b: Pick<BalanceInput, "bankAccountId" | "takenAt">) =>
  `balance-discrepancy-${b.bankAccountId}-${b.takenAt}`;

/**
 * Only money that left the account and no receipt explains is a missing receipt; money that came
 * in is not.
 */
const outflowGapVnd = (result: BalanceEvaluation) =>
  result.exceeds && result.differenceVnd < 0 ? -result.differenceVnd : null;

/** Whether the ledger already holds the entry an answer to this gap was booking. */
const isBooked = (g: BalancePeriod, record: Pick<SampleBudgetRecord, "transactions">) =>
  g.bookingRef !== null && record.transactions.some((t) => t.bankTransactionRef === g.bookingRef);

/**
 * The reference of the entry that books a gap. A period can open again with an amount answered
 * before (a read counted then is rejected later), so an earlier entry's reference is not reused.
 */
function gapBookingRef(
  id: string,
  gapVnd: number,
  record: Pick<SampleBudgetRecord, "transactions">,
): string {
  const base = `balance-gap:${id}:${gapVnd}`;
  let ref = base;
  for (let n = 2; record.transactions.some((t) => t.bankTransactionRef === ref); n++) {
    ref = `${base}:${n}`;
  }
  return ref;
}
