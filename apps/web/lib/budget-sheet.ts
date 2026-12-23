import {
  BANKS,
  BudgetSheetAccountsResponseSchema,
  BudgetSheetResponseSchema,
  CategoryKindSchema,
  CategoryWriteResponseSchema,
  CycleWriteResponseSchema,
  PlanChecksResponseSchema,
  PlanProblemSchema,
  type BudgetSheetAccountRow,
  type BudgetSheetCategoryRow,
  type BudgetSheetCycle,
  type CategoryWriteRequest,
  type CycleWriteRequest,
  type Priority,
} from "@my-wife/contracts";
import { z } from "zod";
import type { Locale } from "./i18n";
import { formatVnd } from "./money-input";

type CategoryKind = z.infer<typeof CategoryKindSchema>;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The five tabs of the sheet, in display order; the keys are the `tab` query values. */
export const SHEET_TABS = ["cycle", "categories", "accounts", "rules", "transfers"] as const;
export type SheetTab = (typeof SHEET_TABS)[number];
export const CYCLE_KEYS = ["current", "next"] as const;
export type CycleKey = (typeof CYCLE_KEYS)[number];

/** The longest transfer code of a category, the same as the budget service accepts. */
export const CATEGORY_CODE_MAX_LENGTH = 4;

/** Unknown or missing query values fall back to the defaults. */
export function parseSheetQuery(tab: unknown, cycle: unknown): { tab: SheetTab; cycle: CycleKey } {
  return {
    tab: SHEET_TABS.find((x) => x === tab) ?? "cycle",
    cycle: CYCLE_KEYS.find((x) => x === cycle) ?? "current",
  };
}

export const sheetPageUrl = (tab: SheetTab, cycle: CycleKey): string =>
  `/budget/sheet?tab=${tab}&cycle=${cycle}`;

const query = (cycle: CycleKey, first: "?" | "&") => (cycle === "next" ? `${first}cycle=next` : "");

export interface SheetData {
  cycle: BudgetSheetCycle;
  readOnly: boolean;
  fixedCostsNote: string | null;
  categories: BudgetSheetCategoryRow[];
  accounts: BudgetSheetAccountRow[];
}

export type SheetResult =
  | { status: "ready"; data: SheetData }
  /** No cycle at all. */
  | { status: "empty" }
  /** The next cycle has no draft. */
  | { status: "no_next" }
  | { status: "error" };

const ErrorBody = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.string() }),
});

async function errorCode(res: Response): Promise<string | null> {
  try {
    const parsed = ErrorBody.safeParse(await res.json());
    return parsed.success ? parsed.data.error.code : null;
  } catch {
    return null;
  }
}

/** Reads the cycle and categories of one cycle together with its accounts. */
export async function loadSheet(cycle: CycleKey, doFetch: FetchLike = fetch): Promise<SheetResult> {
  try {
    const init: RequestInit = { cache: "no-store" };
    const [main, accounts] = await Promise.all([
      doFetch(`/api/budget/sheet${query(cycle, "?")}`, init),
      doFetch(`/api/budget/sheet?tab=accounts${query(cycle, "&")}`, init),
    ]);
    if (main.status === 404) {
      return (await errorCode(main)) === "budget.no_next_draft"
        ? { status: "no_next" }
        : { status: "empty" };
    }
    if (!main.ok || !accounts.ok) return { status: "error" };
    const sheet = BudgetSheetResponseSchema.safeParse(await main.json());
    const list = BudgetSheetAccountsResponseSchema.safeParse(await accounts.json());
    if (!sheet.success || !sheet.data.ok || !list.success || !list.data.ok) {
      return { status: "error" };
    }
    const { data } = sheet.data;
    return {
      status: "ready",
      data: {
        cycle: data.cycle,
        readOnly: data.readOnly,
        fixedCostsNote: data.fixedCostsNote,
        categories: data.tabs.categories,
        accounts: list.data.data.tabs.accounts,
      },
    };
  } catch {
    return { status: "error" };
  }
}

/** The states of the current cycle in which the budget service drafts the next one. */
const DRAFTABLE: readonly BudgetSheetCycle["state"][] = ["running", "closing", "closed"];

/**
 * Asks the budget service for the next cycle's draft (Q-0033, AT-A), then reads it. A repeat call
 * returns the stored draft, so asking first means no read of a draft that is not there yet. A
 * current cycle that has not opened has no next draft and is refused one, so nothing is sent.
 */
export async function openNextSheet(
  now: SheetResult,
  doFetch: FetchLike = fetch,
): Promise<SheetResult> {
  if (now.status !== "ready") return now;
  if (!DRAFTABLE.includes(now.data.cycle.state)) return { status: "no_next" };
  try {
    const res = await doFetch("/api/budget/cycles/next-draft", { method: "POST" });
    if (res.ok) return await loadSheet("next", doFetch);
    if (res.status < 500) return { status: "no_next" };
    // A draft stored earlier can still be read when the service fails to announce it.
    const stored = await loadSheet("next", doFetch);
    return stored.status === "ready" ? stored : { status: "error" };
  } catch {
    return { status: "error" };
  }
}

/**
 * A background read changes the screen only when it finds the cycle in another state, so a
 * failed or empty one never replaces the sheet. Any other read is applied as it is.
 */
export const keepsSheet = (
  background: boolean,
  before: SheetData | null,
  shown: SheetResult,
): boolean =>
  background && (shown.status !== "ready" || shown.data.cycle.state === before?.cycle.state);

export type PlanProblem = z.infer<typeof PlanProblemSchema>;

/** The problems of the plan of one cycle, or null when they cannot be read. */
export async function loadChecks(
  cycle: CycleKey,
  doFetch: FetchLike = fetch,
): Promise<PlanProblem[] | null> {
  try {
    const res = await doFetch(`/api/budget/plan/checks${query(cycle, "?")}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const parsed = PlanChecksResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok ? parsed.data.data.problems : null;
  } catch {
    return null;
  }
}

export interface SheetRead {
  /** The current cycle, which dates the two cycle pills. */
  now: SheetResult;
  /** The selected cycle. */
  shown: SheetResult;
  problems: PlanProblem[] | null;
}

/**
 * Reads what the screen shows for the selected cycle. The current cycle is read first, because its
 * state says whether the next one can be drafted, and the next cycle's checks after its sheet.
 */
export async function readSheet(which: CycleKey, doFetch: FetchLike = fetch): Promise<SheetRead> {
  if (which === "current") {
    const [now, problems] = await Promise.all([
      loadSheet(which, doFetch),
      loadChecks(which, doFetch),
    ]);
    return { now, shown: now, problems };
  }
  const now = await loadSheet("current", doFetch);
  const shown = await openNextSheet(now, doFetch);
  const problems = shown.status === "ready" ? await loadChecks(which, doFetch) : null;
  return { now, shown, problems };
}

/** A locale key with its parameters. */
export interface Message {
  key: string;
  params?: Record<string, string | number>;
}

const P = "budget.sheet";

const WRITE_ERRORS: readonly string[] = [
  "plan_locked",
  "locked_cell",
  "past_week",
  "validation_failed",
  "category_in_use",
  "category_not_found",
  "no_categories",
  "no_next_draft",
  "week_not_found",
  "week_split_not_manual",
];

/** The message of a refused write, by the error code of the service. */
export function writeErrorKey(code: string | null): string {
  const short = code?.replace(/^budget\./, "") ?? "";
  return `${P}.error.${WRITE_ERRORS.includes(short) ? short : "save"}`;
}

export interface WriteOutcome {
  /** Nothing was sent, so the messages of the earlier write stay. */
  idle?: boolean;
  /** Gold note of a capped, spread or moved value. */
  note: Message | null;
  errorKey: string | null;
}

async function post(url: string, body: unknown, doFetch: FetchLike): Promise<Response> {
  return doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const failed = (code: string | null): WriteOutcome => ({
  note: null,
  errorKey: writeErrorKey(code),
});

/** Writes the cycle total, the split, a week limit or moves the rest. The service caps. */
export async function writeCycle(
  req: CycleWriteRequest,
  cycle: CycleKey,
  before: BudgetSheetCycle,
  doFetch: FetchLike = fetch,
): Promise<WriteOutcome> {
  try {
    const res = await post(`/api/budget/sheet/cycle${query(cycle, "?")}`, req, doFetch);
    if (!res.ok) return failed(await errorCode(res));
    const parsed = CycleWriteResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return failed(null);
    const { stored, capped } = parsed.data.data;
    let note: Message | null = null;
    if (typeof stored === "number" && req.field === "moveRest") {
      const moved = stored - (before.weekLimitsVnd[req.weekIndex - 1] ?? 0);
      note = {
        key: `${P}.note.moved`,
        params: { amount: formatVnd(moved), week: req.weekIndex },
      };
    } else if (typeof stored === "number" && capped && req.field === "weekLimitVnd") {
      // The cap is the total minus all the other weeks, later ones included.
      const others = parsed.data.data.cycle.weekLimitsVnd.filter((_, i) => i !== req.weekIndex - 1);
      note = {
        key: `${P}.note.week_capped`,
        params: {
          week: req.weekIndex,
          stored: formatVnd(stored),
          taken: formatVnd(others.reduce((a, b) => a + b, 0)),
          total: formatVnd(parsed.data.data.cycle.totalVnd),
          others: others.length,
        },
      };
    }
    return { note, errorKey: null };
  } catch {
    return failed(null);
  }
}

/** Writes a category field, adds or deletes a category, or spreads the rest. */
export async function writeCategory(
  req: CategoryWriteRequest,
  cycle: CycleKey,
  before: { totalVnd: number; rows: CategoryLine[]; locale: Locale },
  doFetch: FetchLike = fetch,
): Promise<WriteOutcome & { addedId?: string }> {
  try {
    // The service names an added category, so it has to know the language the user reads.
    const locale = req.action === "add" ? `locale=${before.locale}` : "";
    const params = [query(cycle, "?").slice(1), locale].filter(Boolean).join("&");
    const url = `/api/budget/sheet/categories${params && `?${params}`}`;
    const res = await post(url, req, doFetch);
    if (!res.ok) return failed(await errorCode(res));
    const parsed = CategoryWriteResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return failed(null);
    const { stored, capped } = parsed.data.data;
    let note: Message | null = null;
    if (req.action === "spreadRemaining" && typeof stored === "number") {
      note = {
        key: `${P}.note.spread`,
        params: { amount: formatVnd(stored), count: before.rows.length },
      };
    } else if (req.action === "set" && capped && typeof stored === "number") {
      note = {
        key: `${P}.note.category_capped`,
        params: {
          name: before.rows.find((r) => r.id === req.entityId)?.name ?? "",
          stored: formatVnd(stored),
          taken: formatVnd(before.totalVnd - stored),
          total: formatVnd(before.totalVnd),
        },
      };
    }
    return {
      note,
      errorKey: null,
      ...(req.action === "add" && typeof stored === "string" ? { addedId: stored } : {}),
    };
  } catch {
    return failed(null);
  }
}

/** The messages to show after a queued write, or null to leave those on screen. */
export function messagesAfter(done: { outcome: WriteOutcome; shown: boolean }) {
  const { outcome, shown } = done;
  if (outcome.idle) return null;
  // The note belongs to the cycle it was written in; a refusal is always shown.
  return { note: shown ? outcome.note : null, errorKey: outcome.errorKey };
}

/**
 * Runs writes one after the other. A write stays bound to the cycle it was made in, with that
 * cycle's data, even when another cycle is selected before it runs; what is read again afterwards
 * is the cycle selected then. `shown` tells whether the written cycle is still the selected one.
 */
export function createWriteQueue(deps: {
  selected: () => CycleKey;
  data: (cycle: CycleKey) => SheetData | null;
  reread: (cycle: CycleKey) => Promise<void>;
}) {
  let tail: Promise<unknown> = Promise.resolve();
  return <T extends WriteOutcome>(
    cycle: CycleKey,
    send: (before: SheetData, cycle: CycleKey) => Promise<T>,
  ): Promise<{ outcome: T; shown: boolean } | null> => {
    const run = tail.then(async () => {
      const before = deps.data(cycle);
      if (!before) return null;
      const outcome = await send(before, cycle);
      await deps.reread(deps.selected());
      return { outcome, shown: deps.selected() === cycle };
    });
    tail = run.catch(() => undefined);
    return run;
  };
}

export interface CategoryLine {
  id: string;
  name: string;
  shortCode: string;
  priority: Priority;
  kind: CategoryKind;
  amountVnd: number;
  /** Empty when no account of the cycle manages the category. */
  accountId: string;
}

export function categoryLines(data: SheetData): CategoryLine[] {
  return data.categories.map((row) => {
    const value = (field: string) => row.cells.find((c) => c.field === field)?.value;
    const accountId = String(value("bankAccountId") ?? "");
    return {
      id: row.entityId,
      name: String(value("name") ?? ""),
      shortCode: String(value("shortCode") ?? ""),
      priority: value("priority") as Priority,
      kind: value("kind") as CategoryKind,
      amountVnd: Number(value("cycleLimitVnd") ?? 0),
      accountId: data.accounts.some((a) => a.entityId === accountId) ? accountId : "",
    };
  });
}

/** "name · bank"; the name alone when the BIN names no listed bank (Q-0033, AW-A). */
export function accountOptions(data: SheetData): { value: string; label: string }[] {
  return data.accounts.map((a) => {
    const value = (field: string) => String(a.cells.find((c) => c.field === field)?.value ?? "");
    const bank = BANKS.find((b) => b.bin === value("bankBin"))?.name;
    const name = value("name");
    return { value: a.entityId, label: bank ? `${name} · ${bank}` : name };
  });
}

/** A cycle whose plan is fixed: a signed or running one, or one that is closing or closed. */
export const isLocked = (data: SheetData): boolean =>
  data.readOnly || data.cycle.state === "running" || data.cycle.signedAt !== undefined;

const DAY_MS = 86_400_000;
const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
const dayMonth = (day: string): string => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** "16/11 – 13/12" for a cycle of `weeks` weeks starting on `firstDay`. */
export const cycleRange = (firstDay: string, weeks: number): string =>
  `${dayMonth(firstDay)} – ${dayMonth(addDays(firstDay, 7 * weeks - 1))}`;

/** The dates of the cycle after the one given. */
export const nextCycleRange = (firstDay: string, weeks: number): string =>
  cycleRange(addDays(firstDay, 7 * weeks), weeks);

/** "16 – 22/11", or "30/11 – 06/12" across two months. */
export function weekRange(firstDay: string, week: number): string {
  const first = addDays(firstDay, 7 * (week - 1));
  const last = addDays(first, 6);
  return first.slice(0, 7) === last.slice(0, 7)
    ? `${first.slice(8, 10)} – ${dayMonth(last)}`
    : `${dayMonth(first)} – ${dayMonth(last)}`;
}

export type WeekTag = "past" | "running" | "upcoming";

export function weekTag(cycle: BudgetSheetCycle, week: number): WeekTag {
  if (cycle.state === "closing" || cycle.state === "closed") return "past";
  if (cycle.weekIndex === null) return "upcoming";
  if (week === cycle.weekIndex) return "running";
  return week < cycle.weekIndex ? "past" : "upcoming";
}

export interface Totals {
  totalVnd: number;
  weeksSum: number;
  categoriesSum: number;
  accountsSum: number;
  /** Categories that no account of the cycle manages. */
  unassigned: number;
  weeksOk: boolean;
  categoriesOk: boolean;
  accountsOk: boolean;
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** Sums and differences of stored values only; every rule about them lives in the service. */
export function totals(data: SheetData): Totals {
  const { totalVnd, weekLimitsVnd } = data.cycle;
  const lines = categoryLines(data);
  const weeksSum = sum(weekLimitsVnd);
  const categoriesSum = sum(lines.map((l) => l.amountVnd));
  const accountsSum = sum(data.accounts.map((a) => a.cycleAmountVnd));
  const unassigned = lines.filter((l) => l.accountId === "").length;
  // Penalty money is received, not planned, so its category may stay at 0 (as the plan checks do).
  const penaltyAccounts = new Set(
    data.accounts
      .filter((a) => a.cells.some((c) => c.field === "kind" && c.value === "penalty_savings"))
      .map((a) => a.entityId),
  );
  const positive = totalVnd > 0;
  return {
    totalVnd,
    weeksSum,
    categoriesSum,
    accountsSum,
    unassigned,
    weeksOk: positive && weeksSum === totalVnd && weekLimitsVnd.every((w) => w > 0),
    categoriesOk:
      positive &&
      lines.length > 0 &&
      categoriesSum === totalVnd &&
      lines.every((l) => l.amountVnd > 0 || penaltyAccounts.has(l.accountId)),
    accountsOk: positive && unassigned === 0 && accountsSum === totalVnd,
  };
}

/** The line of one problem in the checks box, worded as the artboard words it. */
export function problemMessage(problem: PlanProblem, weeks: number | string): Message {
  const params: Record<string, string | number> = { ...problem.params };
  let key = problem.messageKey;
  const expected = Number(problem.params.expectedVnd);
  const actual = Number(problem.params.actualVnd);
  if (Number.isFinite(expected) && Number.isFinite(actual)) {
    params.amount = formatVnd(Math.abs(expected - actual));
    params.weeks = weeks;
    if (problem.code === "categories_sum_mismatch" && actual > expected) key += "_over";
  }
  if (problem.params.category === "") return { key: `${key}_unnamed`, params };
  return { key, params };
}
