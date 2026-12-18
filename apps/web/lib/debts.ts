import {
  CreateDebtRequestSchema,
  DebtListResponseSchema,
  DebtResponseSchema,
  type Debt,
} from "@my-wife/contracts";
import type { z } from "zod";
import { parseVnd } from "./money-input";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type DebtsResult = { status: "ready"; debts: Debt[] } | { status: "error" };

/** A debt that can still be closed: open or partly paid. */
export function isOpenDebt(debt: Pick<Debt, "state">): boolean {
  return debt.state === "open" || debt.state === "partially_settled";
}

/** What is still owed on a debt, in integer VND; a closed debt owes nothing. */
export function remainingVnd(debt: Pick<Debt, "amountVnd" | "settledVnd" | "state">): number {
  if (!isOpenDebt(debt)) return 0;
  return Math.max(0, debt.amountVnd - debt.settledVnd);
}

/** Reads every debt in service order; an empty ledger is a ready result with no rows. */
export async function loadDebts(doFetch: FetchLike = fetch): Promise<DebtsResult> {
  try {
    const res = await doFetch("/api/budget/debts", { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const parsed = DebtListResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    return { status: "ready", debts: parsed.data.data.debts };
  } catch {
    return { status: "error" };
  }
}

/** Offset of a zone from UTC at a moment, in milliseconds. */
function zoneOffsetMs(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** The due moment of a picked day: 23:59:59 of that day in the zone, UTC ISO; null without a day. */
export function dueAtForDate(day: string, zone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59);
  let safeZone = zone;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    safeZone = "UTC";
  }
  let at = wall - zoneOffsetMs(wall, safeZone);
  at = wall - zoneOffsetMs(at, safeZone);
  return new Date(at).toISOString();
}

/** Save debt is offered when a person and an amount above 0 are entered. */
export function canSaveDebt(person: string, amount: string): boolean {
  return person.trim() !== "" && (parseVnd(amount) ?? 0) > 0;
}

const KNOWN_REFUSALS = new Set([
  "budget.invalid_debt",
  "budget.cycle_not_found",
  "budget.debt_not_found",
  "budget.debt_closed",
  "budget.debt_wrong_kind",
  "budget.debt_no_category",
  "budget.cycle_not_running",
]);

/** Locale key of the line shown for a refusal code; unknown codes use the generic line. */
export function debtErrorKey(code: string): string {
  return KNOWN_REFUSALS.has(code)
    ? `budget.debts.error.${code.slice("budget.".length)}`
    : "budget.debts.error.generic";
}

export type DebtActionResult = { ok: true } | { ok: false; errorKey: string };

async function send(doFetch: FetchLike, url: string, body?: unknown): Promise<DebtActionResult> {
  const failed = { ok: false, errorKey: debtErrorKey("") } as const;
  try {
    const res = await doFetch(url, {
      method: "POST",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const parsed = DebtResponseSchema.safeParse(await res.json());
    if (!parsed.success) return failed;
    if (parsed.data.ok) return res.ok ? { ok: true } : failed;
    return { ok: false, errorKey: debtErrorKey(parsed.data.error.code) };
  } catch {
    return failed;
  }
}

export interface NewDebt {
  kind: Debt["kind"];
  person: string;
  /** Digits only. */
  amount: string;
  /** `YYYY-MM-DD` or empty. */
  dueDay: string;
  timeZone: string;
}

/** Records a debt; the form has no category, so a write-off picks one later (ADR 0072). */
export function createDebt(input: NewDebt, doFetch: FetchLike = fetch): Promise<DebtActionResult> {
  const body: z.infer<typeof CreateDebtRequestSchema> = {
    kind: input.kind,
    person: input.person.trim(),
    amountVnd: parseVnd(input.amount) ?? 0,
    dueAt: dueAtForDate(input.dueDay, input.timeZone),
    fundingCategoryId: null,
  };
  return send(doFetch, "/api/budget/debts", body);
}

/** Closes a debt: "Write off" for a receivable, "Mark as paid" for a payable. */
export function closeDebt(
  debt: Pick<Debt, "id" | "kind">,
  doFetch: FetchLike = fetch,
): Promise<DebtActionResult> {
  const action = debt.kind === "receivable" ? "write-off" : "paid";
  return send(doFetch, `/api/budget/debts/${encodeURIComponent(debt.id)}/${action}`);
}
