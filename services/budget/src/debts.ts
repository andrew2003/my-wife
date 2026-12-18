import {
  CreateDebtRequestSchema,
  SETTINGS,
  type Debt,
  type EventEnvelope,
  type SettingKey,
} from "@my-wife/contracts";
import { CONTINGENCY_SHORT_CODE } from "./exceptions";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import type { TransactionRecord } from "./transactions";
import { getCategoryBalances } from "./transactions";
import { pickWantCategory } from "./unknown-spend";

const DAY_MS = 86_400_000;

/** A debt of the ledger (spec 10 section 6) with the bookkeeping flags of its events. */
export interface DebtRecord extends Debt {
  openedAt: string;
  /** False until `debt.opened` was published, so a failed publish is retried. */
  openedAnnounced: boolean;
  /** Set when an overdue receivable was written off: the expense transaction it produced. */
  writeOffTransactionId?: string;
  /** False until `debt.written_off` (and the `txn.recorded` of the expense) was published. */
  writtenOffAnnounced?: boolean;
}

export type CreateDebtRequest = Pick<
  Debt,
  "kind" | "person" | "amountVnd" | "dueAt" | "fundingCategoryId"
>;

type Settings = Partial<Record<SettingKey, unknown>>;

const nonNegInt = (raw: unknown, fallback: number) =>
  Number.isSafeInteger(raw) && (raw as number) >= 0 ? (raw as number) : fallback;

/** Days after the due date when the user is asked "keep waiting or write off". */
export const writeOffPromptDays = (settings: Settings) =>
  nonNegInt(
    settings["debt.receivable_write_off_prompt_days"],
    SETTINGS["debt.receivable_write_off_prompt_days"].default,
  );

/**
 * Pure: the date a debt counts as due. A requested date is kept; otherwise it is `openedAt` plus
 * `defaultDays`. A debt added without a date keeps `dueAt: null` (MW-375); the default only
 * times its write-off prompt (and is the stored deadline of a shared expense, MW-062).
 */
export function resolveDueAt(
  openedAt: Date,
  requestedDueAt: string | null,
  defaultDays: number,
): string {
  if (requestedDueAt) return requestedDueAt;
  return new Date(openedAt.getTime() + defaultDays * DAY_MS).toISOString();
}

/** Pure: true once `now` is more than `promptDays` days after the due date (spec 10 section 12). */
export function isPastWriteOffPrompt(dueAt: string, now: Date, promptDays: number): boolean {
  return now.getTime() > Date.parse(dueAt) + promptDays * DAY_MS;
}

/** Pure: the part of a debt that is still owed. */
export const openAmountVnd = (d: Pick<Debt, "amountVnd" | "settledVnd">) =>
  Math.max(0, d.amountVnd - d.settledVnd);

export interface DebtDeps {
  store: SampleBudgetStore;
  now: () => Date;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Settings>;
}

export type OpenDebtResult =
  | { ok: true; data: Debt }
  | { ok: false; error: { code: "budget.invalid_debt" | "budget.cycle_not_found" } };

/** Opens debts (a loan to a friend, a borrow) and announces `debt.opened` once. */
export function createDebtOpener(deps: DebtDeps) {
  async function announceOwed(userId: string): Promise<void> {
    const record = await deps.store.find(userId);
    for (const d of record?.debts ?? []) {
      if (d.openedAnnounced) continue;
      await deps.publish({
        id: `debt-opened-${d.id}`,
        type: "debt.opened",
        occurredAt: d.openedAt,
        userId,
        schemaVersion: 1,
        payload: { debtId: d.id, kind: d.kind, amountVnd: d.amountVnd, dueAt: d.dueAt },
      } as EventEnvelope);
      await deps.store.markDebtOpenedAnnounced(userId, d.id);
    }
  }

  async function open(userId: string, request: unknown): Promise<OpenDebtResult> {
    const parsed = CreateDebtRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.amountVnd <= 0) {
      return { ok: false, error: { code: "budget.invalid_debt" } };
    }
    const record = await deps.store.find(userId);
    if (!record) return { ok: false, error: { code: "budget.cycle_not_found" } };
    const req = parsed.data;
    if (req.fundingCategoryId && !record.categories.some((c) => c.id === req.fundingCategoryId)) {
      return { ok: false, error: { code: "budget.invalid_debt" } };
    }
    const at = deps.now();
    const debt: DebtRecord = {
      id: deps.newId(),
      kind: req.kind,
      person: req.person,
      amountVnd: req.amountVnd,
      settledVnd: 0,
      dueAt: req.dueAt,
      state: "open",
      fundingCategoryId: req.fundingCategoryId,
      openedAt: at.toISOString(),
      openedAnnounced: false,
    };
    await deps.store.openDebt(userId, debt, at);
    await announceOwed(userId);
    return { ok: true, data: toDebt(debt) };
  }

  return { open, announceOwed };
}

export function toDebt(d: DebtRecord): Debt {
  return {
    id: d.id,
    kind: d.kind,
    person: d.person,
    amountVnd: d.amountVnd,
    settledVnd: d.settledVnd,
    dueAt: d.dueAt,
    state: d.state,
    fundingCategoryId: d.fundingCategoryId,
  };
}

/** Receivables still owing money whose write-off prompt was ignored (spec 10 section 6). */
export function receivablesToWriteOff(
  debts: readonly DebtRecord[],
  now: Date,
  promptDays: number,
): DebtRecord[] {
  return debts.filter(
    (d) =>
      d.kind === "receivable" &&
      (d.state === "open" || d.state === "partially_settled") &&
      openAmountVnd(d) > 0 &&
      isPastWriteOffPrompt(
        resolveDueAt(new Date(d.openedAt), d.dueAt, promptDays),
        now,
        promptDays,
      ),
  );
}

const WRITE_OFF_REF_PREFIX = "debt-write-off-";

/** Whether a bank reference names a debt write-off: an expense on the books that moved no money. */
export const isDebtWriteOffRef = (bankTransactionRef: string | undefined): boolean =>
  bankTransactionRef?.startsWith(WRITE_OFF_REF_PREFIX) ?? false;

/** The expense a write-off records: the open amount, booked to `category`. No money moves. */
function writeOffTransaction(
  debt: DebtRecord,
  cycleId: string,
  category: { id: string; bankAccountId: string },
  id: string,
  bookedAt: Date,
): TransactionRecord {
  return {
    id,
    cycleId,
    receiptId: `debt:${debt.id}`,
    bankTransactionRef: `${WRITE_OFF_REF_PREFIX}${debt.id}`,
    bankAccountId: category.bankAccountId,
    direction: "out",
    amountVnd: openAmountVnd(debt),
    occurredAt: bookedAt.toISOString(),
    memo: `write-off ${debt.id}`,
    counterparty: debt.person,
    transactionType: "loan_out",
    reconciliationResult: "adjusted",
    categoryId: category.id,
    announced: false,
  };
}

/**
 * Books every receivable that is overdue past the prompt days as an expense of its funding
 * category (the first `want` category with room when it has none; nothing is booked when the user
 * has no `want` category). Called when a week closes, with the end of that week as the booking
 * time so the expense counts in the week being closed. Idempotent: a written-off debt is skipped.
 * Then publishes the events still owed (`txn.recorded`, `debt.written_off`); a failed publish is
 * retried by the next call.
 */
export async function writeOffOverdueReceivables(
  deps: Omit<DebtDeps, "readSettings"> & { settings: Settings },
  userId: string,
  now: Date,
  bookedAt: Date,
  /** The instant the receivables must be overdue at; `now` when omitted. */
  overdueAt: Date = now,
): Promise<void> {
  const promptDays = writeOffPromptDays(deps.settings);
  const record = await deps.store.find(userId);
  if (!record || record.cycle.state !== "running") return;
  for (const debt of receivablesToWriteOff(record.debts, overdueAt, promptDays)) {
    const fresh = (await deps.store.find(userId)) ?? record;
    const category = debt.fundingCategoryId
      ? fresh.categories.find((c) => c.id === debt.fundingCategoryId)
      : pickWantCategory(fresh.categories, getCategoryBalances(fresh), openAmountVnd(debt));
    if (!category) continue;
    const txn = writeOffTransaction(debt, fresh.cycle.id, category, deps.newId(), bookedAt);
    await deps.store.writeOffDebt(userId, debt.id, txn, now);
  }
  await announceWriteOffs(deps, userId, now);
}

async function announceWriteOffs(
  deps: Pick<DebtDeps, "store" | "publish">,
  userId: string,
  now: Date,
): Promise<void> {
  const record: SampleBudgetRecord | undefined = await deps.store.find(userId);
  for (const d of record?.debts ?? []) {
    if (d.state !== "written_off" || d.writtenOffAnnounced !== false) continue;
    const txn = record!.transactions.find((t) => t.id === d.writeOffTransactionId);
    if (!txn) continue;
    if (!txn.announced) {
      await deps.publish({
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
      } as EventEnvelope);
      await deps.store.markTransactionAnnounced(userId, txn.id);
    }
    await deps.publish({
      id: `debt-written-off-${d.id}`,
      type: "debt.written_off",
      occurredAt: now.toISOString(),
      userId,
      schemaVersion: 1,
      payload: { debtId: d.id, amountVnd: txn.amountVnd, bookedToCategoryId: txn.categoryId },
    } as EventEnvelope);
    await deps.store.markDebtWrittenOffAnnounced(userId, d.id);
  }
}

export type CloseDebtError =
  | "budget.debt_not_found"
  | "budget.debt_closed"
  | "budget.debt_wrong_kind"
  | "budget.debt_no_category"
  | "budget.cycle_not_running";

export type CloseDebtResult =
  { ok: true; data: Debt } | { ok: false; error: { code: CloseDebtError } };

export type DebtCloserDeps = Omit<DebtDeps, "readSettings"> & {
  /** A failed publish after the debt was closed; `createOwedDebtRetry` sends it later. */
  onError: (err: unknown, debtId: string) => void;
};

/**
 * The two ways the user closes a debt by hand (MW-375). Both only record a fact. A receivable is
 * written off: its open amount becomes an expense of the funding category, else the contingency
 * fund, else the first `want` category with room. A payable is marked as paid: it is settled and
 * nothing is booked, because repaying a loan is not an expense (spec 10 section 6).
 */
export function createDebtCloser(deps: DebtCloserDeps) {
  const fail = (code: CloseDebtError): CloseDebtResult => ({ ok: false, error: { code } });

  async function findOpen(userId: string, debtId: string, kind: Debt["kind"]) {
    const record = await deps.store.find(userId);
    const debt = record?.debts.find((d) => d.id === debtId);
    if (!record || !debt) return "budget.debt_not_found" as const;
    if (debt.kind !== kind) return "budget.debt_wrong_kind" as const;
    const open = debt.state === "open" || debt.state === "partially_settled";
    if (!open || openAmountVnd(debt) === 0) return "budget.debt_closed" as const;
    return { record, debt };
  }

  async function current(userId: string, debtId: string): Promise<CloseDebtResult> {
    const record = await deps.store.find(userId);
    const debt = record?.debts.find((d) => d.id === debtId);
    return debt ? { ok: true, data: toDebt(debt) } : fail("budget.debt_not_found");
  }

  async function writeOff(userId: string, debtId: string): Promise<CloseDebtResult> {
    const found = await findOpen(userId, debtId, "receivable");
    if (typeof found === "string") return fail(found);
    const { record, debt } = found;
    if (record.cycle.state !== "running") return fail("budget.cycle_not_running");
    const category =
      record.categories.find((c) => c.id === debt.fundingCategoryId) ??
      record.categories.find((c) => c.shortCode === CONTINGENCY_SHORT_CODE) ??
      pickWantCategory(record.categories, getCategoryBalances(record), openAmountVnd(debt));
    if (!category) return fail("budget.debt_no_category");
    const at = deps.now();
    const txn = writeOffTransaction(debt, record.cycle.id, category, deps.newId(), at);
    const result = await deps.store.writeOffDebt(userId, debtId, txn, at);
    if (result === "not_running") return fail("budget.cycle_not_running");
    if (result === "not_found") return fail("budget.debt_not_found");
    if (result === "not_open") return fail("budget.debt_closed");
    try {
      await announceWriteOffs(deps, userId, at);
    } catch (err) {
      deps.onError(err, debtId);
    }
    return current(userId, debtId);
  }

  async function markPaid(userId: string, debtId: string): Promise<CloseDebtResult> {
    const found = await findOpen(userId, debtId, "payable");
    if (typeof found === "string") return fail(found);
    const result = await deps.store.settleDebt(userId, debtId, deps.now());
    if (result === "not_found") return fail("budget.debt_not_found");
    if (result === "not_open") return fail("budget.debt_closed");
    return current(userId, debtId);
  }

  return { writeOff, markPaid };
}

/**
 * Sends the events still owed by written-off debts. A failure leaves them owed for the next run
 * and does not stop the other users.
 */
export function createOwedDebtRetry(deps: Omit<DebtCloserDeps, "now" | "newId">) {
  return async (now: Date): Promise<void> => {
    for (const { userId, debtId } of await deps.store.listOwedDebtWriteOffs()) {
      try {
        await announceWriteOffs(deps, userId, now);
      } catch (err) {
        deps.onError(err, debtId);
      }
    }
  };
}
