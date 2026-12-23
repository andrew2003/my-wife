import {
  AnswerBalanceGapRequestSchema,
  AnswerBalanceGapResponseSchema,
  AnswerUnknownExpenseRequestSchema,
  AnswerUnknownExpenseResponseSchema,
  ConfirmTemplateRequestSchema,
  ConfirmTemplateResponseSchema,
  SETTINGS,
} from "@my-wife/contracts";
import type { z } from "zod";
import { readOverview, loadTimeZone, localDayMonth, type Overview } from "./budget-overview";
import { localDayAndTime } from "./dashboard";
import { formatVnd } from "./money-input";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type Anomaly = Overview["anomalies"][number];
type Facts = Pick<Overview, "categories" | "bankAccounts" | "anomalies">;

/** A locale key with its parameters; the view translates it. */
export interface Text {
  key: string;
  params?: Record<string, string | number>;
}

/** What a button of a row does. */
export type Command =
  | { kind: "category"; categoryId: string }
  | { kind: "confirm"; receiptId: string; accept: boolean }
  | { kind: "gap_category"; categoryId: string; expectedGapVnd: number }
  | { kind: "bank_fee"; expectedGapVnd: number };

export interface RowAction {
  id: string;
  label: Text;
  primary: boolean;
  command: Command;
}

export interface UnusualRow {
  id: string;
  variant: "unknown" | "template" | "balance" | "other";
  kindKey: string;
  title: Text;
  sub: Text | null;
  /** Signed amount, or null when the service supplies none. */
  amount: string | null;
  actions: RowAction[];
}

const PREFIX = "budget.unusual";
const signed = (sign: "−" | "+", vnd: number) => `${sign}${formatVnd(vnd)}`;

function categoryName(facts: Facts, id: string): string | null {
  return facts.categories.find((c) => c.category.id === id)?.category.name ?? null;
}

function unknownRow(a: Anomaly, facts: Facts, zone: string, now: Date): UnusualRow | null {
  const expense = a.expense;
  if (!expense) return null;
  const at = localDayAndTime(new Date(expense.occurredAt), zone);
  const today = at.day === localDayAndTime(now, zone).day;
  const actions: RowAction[] = [];
  for (const id of expense.offeredCategoryIds) {
    const name = categoryName(facts, id);
    if (name === null) continue;
    actions.push({
      id: `category-${id}`,
      label: { key: `${PREFIX}.action.category`, params: { category: name } },
      primary: false,
      command: { kind: "category", categoryId: id },
    });
  }
  return {
    id: a.id,
    variant: "unknown",
    kindKey: `${PREFIX}.kind.no_code`,
    title: today
      ? { key: `${PREFIX}.title.unknown_today`, params: { time: at.time } }
      : {
          key: `${PREFIX}.title.unknown_day`,
          params: { time: at.time, date: localDayMonth(expense.occurredAt, zone) },
        },
    sub: { key: `${PREFIX}.sub.unknown` },
    amount: signed("−", expense.amountVnd),
    actions,
  };
}

function templateRow(a: Anomaly, zone: string): UnusualRow | null {
  const receipt = a.receipt;
  if (!receipt) return null;
  const at = localDayAndTime(new Date(receipt.occurredAt), zone);
  const params = {
    memo: receipt.memo,
    time: at.time,
    date: localDayMonth(receipt.occurredAt, zone),
    ...(receipt.shortCode ? { code: receipt.shortCode } : {}),
  };
  const action = (accept: boolean): RowAction => ({
    id: accept ? "confirm" : "reject",
    label: { key: `${PREFIX}.action.${accept ? "correct" : "wrong"}` },
    primary: accept,
    command: { kind: "confirm", receiptId: receipt.receiptId, accept },
  });
  return {
    id: a.id,
    variant: "template",
    kindKey: `${PREFIX}.kind.new_template`,
    title: { key: `${PREFIX}.title.template.${receipt.reason}` },
    sub: { key: `${PREFIX}.sub.${receipt.shortCode ? "template" : "template_no_code"}`, params },
    amount: signed(receipt.direction === "in" ? "+" : "−", receipt.amountVnd),
    actions: [action(true), action(false)],
  };
}

function balanceRow(a: Anomaly, facts: Facts): UnusualRow | null {
  const gap = a.missingReceipt;
  if (!gap) return null;
  const rawAccount = facts.bankAccounts.find((b) => b.id === gap.bankAccountId)?.name ?? "";
  // The sentence puts the account name mid-phrase, so its first letter reads in lower case.
  const account = rawAccount.charAt(0).toLowerCase() + rawAccount.slice(1);
  const suggested = gap.suggestedCategoryId ? categoryName(facts, gap.suggestedCategoryId) : null;
  const actions: RowAction[] = [];
  if (gap.suggestedCategoryId && suggested !== null)
    actions.push({
      id: "gap-category",
      label: { key: `${PREFIX}.action.assign`, params: { category: suggested } },
      primary: true,
      command: {
        kind: "gap_category",
        categoryId: gap.suggestedCategoryId,
        expectedGapVnd: gap.gapVnd,
      },
    });
  actions.push({
    id: "bank-fee",
    label: { key: `${PREFIX}.action.bank_fee` },
    primary: false,
    command: { kind: "bank_fee", expectedGapVnd: gap.gapVnd },
  });
  return {
    id: a.id,
    variant: "balance",
    kindKey: `${PREFIX}.kind.balance`,
    title: { key: `${PREFIX}.title.balance`, params: { account } },
    sub: { key: `${PREFIX}.sub.balance` },
    amount: signed("−", gap.gapVnd),
    actions,
  };
}

/**
 * One row per open anomaly, in the order the service returns them (MW-277). A kind without a drawn
 * row shows its kind label only: no amount, no buttons (Q-AT 4).
 */
export function unusualRows(facts: Facts, zone: string, now: Date): UnusualRow[] {
  return facts.anomalies.map(
    (a) =>
      unknownRow(a, facts, zone, now) ??
      templateRow(a, zone) ??
      balanceRow(a, facts) ?? {
        id: a.id,
        variant: "other",
        kindKey: `${PREFIX}.kind.${a.kind}`,
        title: { key: `budget.anomaly.${a.kind}` },
        sub: null,
        amount: null,
        actions: [],
      },
  );
}

/**
 * The list after a quiet read (Q-AT 2): a handled row stays where it is, although the service no
 * longer lists it; open rows are replaced by the fresh ones and new rows follow.
 */
export function refreshOpenRows(
  shown: readonly UnusualRow[],
  fresh: readonly UnusualRow[],
  handled: Readonly<Record<string, Text>>,
): UnusualRow[] {
  const byId = new Map(fresh.map((row) => [row.id, row]));
  const kept = shown.flatMap((row) => (handled[row.id] ? [row] : (byId.get(row.id) ?? [])));
  const listed = new Set(kept.map((row) => row.id));
  return [...kept, ...fresh.filter((row) => !listed.has(row.id))];
}

/** The outcome sentence of a handled row. */
export function outcomeText(command: Command, facts: Pick<Facts, "categories">): Text {
  const name = (id: string) =>
    facts.categories.find((c) => c.category.id === id)?.category.name ?? "";
  switch (command.kind) {
    case "category":
      return { key: `${PREFIX}.outcome.assigned`, params: { category: name(command.categoryId) } };
    case "gap_category":
      return {
        key: `${PREFIX}.outcome.gap_assigned`,
        params: { category: name(command.categoryId) },
      };
    case "bank_fee":
      return { key: `${PREFIX}.outcome.bank_fee` };
    case "confirm":
      return { key: `${PREFIX}.outcome.${command.accept ? "confirmed" : "rejected"}` };
  }
}

export type UnusualResult =
  { status: "ready"; overview: Overview; zone: string } | { status: "empty" } | { status: "error" };

/** Reads the open anomalies in every cycle state, with the user's time zone. */
export async function loadUnusual(doFetch: FetchLike = fetch): Promise<UnusualResult> {
  const [res, zone] = await Promise.all([readOverview(doFetch), loadTimeZone(doFetch)]);
  if (res.status !== "ready") return res;
  return res.overview.anomalies.length === 0
    ? { status: "empty" }
    : {
        status: "ready",
        overview: res.overview,
        zone: zone || SETTINGS["calendar.time_zone"].default,
      };
}

export type AnswerResult = { ok: true } | { ok: false; errorKey: string };

/** The refusal that calls for reading the list again: it now shows another amount. */
export const GAP_CHANGED = `${PREFIX}.error.gap_changed`;
const GENERIC = `${PREFIX}.error.generic`;
const REFUSALS: Readonly<Record<string, string>> = {
  "budget.category_not_offered": `${PREFIX}.error.category_not_offered`,
  "budget.anomaly_not_found": `${PREFIX}.error.anomaly_not_found`,
  "budget.anomaly_already_answered": `${PREFIX}.error.anomaly_already_answered`,
  "budget.cycle_not_running": `${PREFIX}.error.cycle_not_running`,
  "budget.gap_changed": GAP_CHANGED,
};

async function post(
  url: string,
  body: unknown,
  schema: z.ZodType<{ ok: boolean; error?: { code: string } }>,
  doFetch: FetchLike,
  byStatus: Readonly<Record<number, string>> = {},
): Promise<AnswerResult> {
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = schema.safeParse(await res.json().catch(() => null));
    if (parsed.success && parsed.data.ok && res.ok) return { ok: true };
    const code = parsed.success ? parsed.data.error?.code : undefined;
    return { ok: false, errorKey: (code && REFUSALS[code]) || byStatus[res.status] || GENERIC };
  } catch {
    return { ok: false, errorKey: GENERIC };
  }
}

/** Answers an unknown expense with one of its offered categories. */
export function answerCategory(
  anomalyId: string,
  categoryId: string,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  const body: z.infer<typeof AnswerUnknownExpenseRequestSchema> = { categoryId };
  return post(
    `/api/budget/anomalies/${encodeURIComponent(anomalyId)}/category`,
    body,
    AnswerUnknownExpenseResponseSchema,
    doFetch,
  );
}

/** Answers a balance mismatch: the suggested category or a bank fee. */
export function answerBalanceGap(
  anomalyId: string,
  body: z.infer<typeof AnswerBalanceGapRequestSchema>,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  return post(
    `/api/budget/anomalies/${encodeURIComponent(anomalyId)}/balance-gap`,
    AnswerBalanceGapRequestSchema.parse(body),
    AnswerBalanceGapResponseSchema,
    doFetch,
  );
}

/** Confirms or rejects the first read of a new mail template. */
export function confirmTemplate(
  receiptId: string,
  accept: boolean,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  return post(
    `/api/ingest/receipts/${encodeURIComponent(receiptId)}/confirm-template`,
    ConfirmTemplateRequestSchema.parse({ receiptId, accept }),
    ConfirmTemplateResponseSchema,
    doFetch,
    { 404: `${PREFIX}.error.receipt_not_found`, 409: `${PREFIX}.error.receipt_not_waiting` },
  );
}

/** Runs the command of a button against its route. */
export function runCommand(
  row: { id: string },
  command: Command,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  switch (command.kind) {
    case "category":
      return answerCategory(row.id, command.categoryId, doFetch);
    case "gap_category":
      return answerBalanceGap(
        row.id,
        {
          target: "category",
          categoryId: command.categoryId,
          expectedGapVnd: command.expectedGapVnd,
        },
        doFetch,
      );
    case "bank_fee":
      return answerBalanceGap(
        row.id,
        { target: "bank_fee", expectedGapVnd: command.expectedGapVnd },
        doFetch,
      );
    case "confirm":
      return confirmTemplate(command.receiptId, command.accept, doFetch);
  }
}
