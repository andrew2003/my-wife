import {
  AnswerFaultErrorCodeSchema,
  AnswerFaultRequestSchema,
  AnswerFaultResponseSchema,
  BudgetOverviewResponseSchema,
  ContractStatusResponseSchema,
  EvidenceCatalogueResponseSchema,
  FaultStatusSchema,
  FaultSummaryResponseSchema,
  GetSettingsResponseSchema,
  ListFaultsResponseSchema,
  ListPenaltiesResponseSchema,
  OverLimitResponseSchema,
  RewardsResponseSchema,
  SETTINGS,
  WeeklyPenaltiesResponseSchema,
  type ContractStatus,
  type EvidenceCatalogueRow,
  type EvidenceKind,
  type FaultEntry,
  type FaultStatus,
  type FaultSummary,
  type OverLimitItem,
  type PenaltyLedgerEntry,
  type RewardProgress,
  type WeeklyPenalties,
  type WeeklyPenaltyRow,
} from "@my-wife/contracts";
import type { z } from "zod";
import { weekRange } from "./budget-history";
import { localDayAndTime } from "./dashboard";
import { formatVnd } from "./money-input";
import { shiftDay, weekdayIndex } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type Params = Record<string, string | number>;
/** A locale key with its parameters. */
export interface Text {
  key: string;
  params?: Params;
  /** Locale key used when `key` has no text: a more specific key may be missing. */
  fallback?: string;
}

export const FAULT_FILTERS = ["all", ...FaultStatusSchema.options] as const;
export type FaultFilter = (typeof FAULT_FILTERS)[number];

/** The faults list: a state and, after "View the week's faults", the first day of one week. */
export interface FaultQuery {
  status: FaultFilter;
  week: string | null;
}

const PAGE_SIZE = 50;
/** A safety bound: 40 pages of 50 faults are far more than any fault history. */
const MAX_PAGES = 40;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
/** The weekday locale key and the `DD/MM` of a local day. */
const dayWord = (day: string): Text => ({
  key: `budget.penalties.weekday.${WEEKDAYS[weekdayIndex(day)]}`,
});

/** The address of the tab. */
export const PENALTIES_TAB_URL = "/budget?tab=penalties";
export const RULES_SHEET_URL = "/budget/sheet?tab=rules";

async function getJson<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  url: string,
  schema: S,
): Promise<z.infer<S> | null> {
  try {
    const res = await doFetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = schema.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Data of an `{ ok: true, data }` answer; null on any failure. */
async function readData<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  url: string,
  schema: S,
): Promise<(z.infer<S> & { ok: true })["data"] | null> {
  const body = (await getJson(doFetch, url, schema)) as { ok: boolean; data?: unknown } | null;
  return body && body.ok ? (body.data as (z.infer<S> & { ok: true })["data"]) : null;
}

/** Like `readData`, but tells a failed route from an `{ ok: true, data: null }` answer. */
async function readSection<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  url: string,
  schema: S,
): Promise<{ ok: true; data: (z.infer<S> & { ok: true })["data"] } | { ok: false }> {
  const body = (await getJson(doFetch, url, schema)) as { ok: boolean; data?: unknown } | null;
  return body && body.ok
    ? { ok: true, data: body.data as (z.infer<S> & { ok: true })["data"] }
    : { ok: false };
}

/** The steps of a fault in the list, first to last (L-12). */
const STEP_ORDER: Record<FaultStatus, number> = {
  pending_reason: 0,
  recorded: 1,
  under_review: 2,
  final: 3,
};

/** Faults by step (waiting for an answer first), newest first inside a step. */
export function sortFaults(faults: FaultEntry[]): FaultEntry[] {
  return [...faults].sort(
    (a, b) =>
      STEP_ORDER[a.status] - STEP_ORDER[b.status] || b.occurredAt.localeCompare(a.occurredAt),
  );
}

export type FaultListResult = { ok: true; faults: FaultEntry[] } | { ok: false };

/** Reads every fault of one filter, newest first; the route is paged, the list is not. */
export async function loadFaultList(
  query: FaultQuery,
  doFetch: FetchLike = fetch,
): Promise<FaultListResult> {
  const faults: FaultEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const search = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (query.status !== "all") search.set("status", query.status);
    if (query.week) search.set("week", query.week);
    if (cursor) search.set("cursor", cursor);
    const data = await readData(doFetch, `/api/faults?${search}`, ListFaultsResponseSchema);
    if (!data) return { ok: false };
    faults.push(...data.faults);
    cursor = data.nextCursor ?? null;
    if (!cursor) break;
  }
  return { ok: true, faults: sortFaults(faults) };
}

export interface PenaltiesData {
  summary: FaultSummary;
  faults: FaultEntry[];
  /** Null when `GET /api/penalties/weeks` failed: the card shows "Try again". */
  weeks: WeeklyPenalties | null;
  /** The earliest open penalty, or null when none is due. */
  due: PenaltyLedgerEntry | null;
  /** True when `GET /api/penalties` failed: the unpaid tile shows an error, not "no due penalty". */
  dueFailed: boolean;
  /** Null when its route failed: the card shows "Try again". */
  overLimit: OverLimitItem[] | null;
  catalogue: EvidenceCatalogueRow[] | null;
  /** Null when the route failed (`contractFailed`) or no cycle is open: the rules are then unsigned. */
  contract: ContractStatus | null;
  contractFailed: boolean;
  /** Null when the route failed: the card shows "Try again". */
  rewards: RewardProgress | null;
  /** The settings behind the rules card while the cycle is unsigned. */
  currentRules: CurrentRules;
  /** Category names of the running cycle, by id. */
  categoryNames: Record<string, string>;
  wantOrder: string[];
  zone: string;
  /** The server's local day (summary.today): the service clock may be simulated, the browser's is not. */
  today: string;
  maxFileMb: number;
}

/** The penalty rules as the settings hold them now. */
export interface CurrentRules {
  thresholds: { points: number; amountVnd: number }[];
  weeklyCapVnd: number;
  unlock: { kind: "maturity_date" | "goal" | "end_of_first_cycle_after_trial"; value: string };
}

export function currentRules(values: Record<string, unknown>): CurrentRules {
  const cap = values["penalty.weekly_cap_vnd"];
  const tiers = SETTINGS["fault.thresholds"].schema.safeParse(values["fault.thresholds"]);
  const unlockSetting = SETTINGS["contract.penalty_savings_unlock"];
  const parsed = unlockSetting.schema.safeParse(values["contract.penalty_savings_unlock"]);
  const raw = parsed.success ? parsed.data : unlockSetting.default;
  return {
    thresholds: tiers.success ? tiers.data : SETTINGS["fault.thresholds"].default,
    weeklyCapVnd:
      typeof cap === "number" && cap >= 0 ? cap : SETTINGS["penalty.weekly_cap_vnd"].default,
    unlock:
      typeof raw === "string"
        ? { kind: raw, value: "" }
        : "date" in raw
          ? { kind: "maturity_date", value: raw.date }
          : { kind: "goal", value: formatVnd(raw.goalAmountVnd) },
  };
}

export type PenaltiesResult =
  { status: "ready"; data: PenaltiesData } | { status: "empty" } | { status: "error" };

/** The earliest due entry by due date (Q-AD); entries without a date come last. */
export function earliestDue(penalties: PenaltyLedgerEntry[]): PenaltyLedgerEntry | null {
  const due = penalties.filter((p) => p.status === "due");
  due.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
  return due[0] ?? null;
}

/** Reads every route of the tab. The core routes decide the state; the contract and rewards may fail alone. */
export async function loadPenaltiesScreen(
  query: FaultQuery,
  doFetch: FetchLike = fetch,
): Promise<PenaltiesResult> {
  const [
    summary,
    list,
    weeks,
    ledger,
    overLimit,
    catalogue,
    contract,
    rewards,
    overview,
    settings,
  ] = await Promise.all([
    readData(doFetch, "/api/faults/summary", FaultSummaryResponseSchema),
    loadFaultList(query, doFetch),
    readData(doFetch, "/api/penalties/weeks", WeeklyPenaltiesResponseSchema),
    readData(doFetch, "/api/penalties", ListPenaltiesResponseSchema),
    readData(doFetch, "/api/budget/over-limit", OverLimitResponseSchema),
    readData(doFetch, "/api/faults/evidence-catalogue", EvidenceCatalogueResponseSchema),
    readSection(doFetch, "/api/contracts/status", ContractStatusResponseSchema),
    readData(doFetch, "/api/rewards", RewardsResponseSchema),
    readData(doFetch, "/api/budget/overview", BudgetOverviewResponseSchema),
    readData(doFetch, "/api/settings", GetSettingsResponseSchema),
  ]);
  // Only the fault list and its summary blank the tab; every other section fails alone (L-12).
  if (!summary || !list.ok) return { status: "error" };
  if (
    summary.total === 0 &&
    weeks &&
    ledger &&
    weeks.weeks.length === 0 &&
    overLimit &&
    overLimit.items.length === 0
  )
    return { status: "empty" };
  const values = settings?.values ?? {};
  const zone = zoneOf(values["calendar.time_zone"]);
  const maxFile = values["evidence.max_file_mb"];
  const order = values["penalty.want_deduction_order"];
  return {
    status: "ready",
    data: {
      summary,
      faults: list.faults,
      weeks,
      due: ledger ? earliestDue(ledger.penalties) : null,
      dueFailed: !ledger,
      overLimit: overLimit ? overLimit.items : null,
      catalogue: catalogue ? catalogue.rows : null,
      contract: contract.ok ? contract.data : null,
      contractFailed: !contract.ok,
      rewards,
      currentRules: currentRules(values),
      categoryNames: Object.fromEntries(
        (overview?.categories ?? []).map((c) => [c.category.id, c.category.name]),
      ),
      wantOrder: Array.isArray(order)
        ? order.filter((x): x is string => typeof x === "string")
        : [],
      zone,
      today: summary.today,
      maxFileMb:
        typeof maxFile === "number" && maxFile > 0
          ? maxFile
          : SETTINGS["evidence.max_file_mb"].default,
    },
  };
}

function zoneOf(raw: unknown): string {
  const fallback = SETTINGS["calendar.time_zone"].default;
  if (typeof raw !== "string") return fallback;
  try {
    new Intl.DateTimeFormat("en", { timeZone: raw });
    return raw;
  } catch {
    return fallback;
  }
}

/** Reads the fault list and the summary again after a send; null when either fails. */
export async function reloadFaults(
  query: FaultQuery,
  doFetch: FetchLike = fetch,
): Promise<{ faults: FaultEntry[]; summary: FaultSummary } | null> {
  const [summary, list] = await Promise.all([
    readData(doFetch, "/api/faults/summary", FaultSummaryResponseSchema),
    loadFaultList(query, doFetch),
  ]);
  return summary && list.ok ? { faults: list.faults, summary } : null;
}

/**
 * The tab after a reload. The server's local day comes with the summary, so a tab left open past
 * midnight stops offering an answer on a fault whose deadline day is over.
 */
export function withReload(
  data: PenaltiesData,
  reload: { faults: FaultEntry[]; summary: FaultSummary },
): PenaltiesData {
  return { ...data, ...reload, today: reload.summary.today };
}

// ---------------------------------------------------------------- tiles and filters

/** The count of a filter chip: every fault of the user, not the page. */
export function filterCount(summary: FaultSummary, filter: FaultFilter): number {
  return filter === "all" ? summary.total : summary.counts[filter];
}

export interface Tiles {
  waiting: { count: number; late: boolean };
  points: { value: Text; note: Text };
  /** Null values mean the route failed: the tile shows an error line. */
  unpaid: { value: string | null; note: Text | null };
  fund: { value: string | null };
}

/** The four summary tiles; points are never added here, the summary carries them. */
export function tiles(
  summary: FaultSummary,
  due: PenaltyLedgerEntry | null,
  weeks: WeeklyPenalties | null,
  zone: string,
  dueFailed = false,
): Tiles {
  const count = summary.counts.pending_reason;
  const row = due?.weekFirstDay ? weeks?.weeks.find((w) => w.firstDay === due.weekFirstDay) : null;
  const first = due?.weekFirstDay ?? row?.firstDay ?? null;
  return {
    waiting: { count, late: count > 0 },
    points: {
      value: pointsText(summary.weekCountedPoints),
      note: {
        key: "budget.penalties.tiles.points.note",
        params: { count: summary.weekUnderReviewCount },
      },
    },
    unpaid: {
      value: dueFailed ? null : formatVnd(due?.amountVnd ?? 0),
      note:
        due && first
          ? {
              key: "budget.penalties.tiles.unpaid.note",
              params: {
                range: rangeLabel(first),
                due: due.dueDate ? dayMonth(localDayAndTime(new Date(due.dueDate), zone).day) : "",
              },
            }
          : null,
    },
    fund: { value: weeks ? formatVnd(weeks.paidTotalVnd) : null },
  };
}

/** `{n} point` or `{n} points`. */
export function pointsText(points: number): Text {
  return {
    key: points === 1 ? "budget.penalties.points.one" : "budget.penalties.points.other",
    params: { points },
  };
}

/** "23 – 29/11" of the week that starts on `first`. */
export function rangeLabel(first: string): string {
  const { from, to } = weekRange(first);
  return `${from} – ${to}`;
}

/** The weekday on which the week closes: the day before the week's first day. */
export function weekCloseDay(summary: Pick<FaultSummary, "weekFirstDay">): Text {
  return dayWord(shiftDay(summary.weekFirstDay, -1));
}

// ---------------------------------------------------------------- fault cards

export interface FaultCardContext {
  zone: string;
  summary: Pick<FaultSummary, "weekFirstDay">;
  /** The server's local day, passed in so nothing here reads a clock. */
  today: string;
}

export interface FaultCard {
  id: string;
  /** Whether the fault is still open for a reason or evidence from the user. */
  canAct: boolean;
  awaiting: boolean;
  status: FaultStatus;
  type: string;
  week: Text;
  points: Text;
  title: Text;
  fact: Text;
  statusLine: Text;
  action: Text;
}

const BLOCK_TITLES: Partial<Record<FaultEntry["type"], string>> = {
  tab_away: "tab_away",
  no_face: "no_face",
  camera_off: "camera_off",
  heartbeat_lost: "camera_off",
  late_start: "late_start",
};

/** A date as `{weekday} DD/MM` parts: the weekday word is a locale key. */
function datedWord(day: string): { weekday: Text; date: string } {
  return { weekday: dayWord(day), date: dayMonth(day) };
}

/** Everything a fault card shows, from the fault alone; texts are locale keys with parameters. */
export function faultCard(fault: FaultEntry, ctx: FaultCardContext): FaultCard {
  const at = localDayAndTime(new Date(fault.occurredAt), ctx.zone);
  const today = ctx.today;
  const deadline = localDayAndTime(new Date(fault.faultDeadline), ctx.zone);
  // The service takes an answer until the deadline instant, so its last open day is the one just
  // before it. The server gives only its local day, and it still refuses a late answer itself.
  const lastOpen = new Date(Date.parse(fault.faultDeadline) - 1);
  const open = fault.status !== "final" && today <= localDayAndTime(lastOpen, ctx.zone).day;
  const block = fault.block ?? null;
  const blockKey = BLOCK_TITLES[fault.type];
  const minutes = block?.spanSeconds != null ? Math.round(block.spanSeconds / 60) : null;
  const dated = datedWord(at.day);
  // Weekday words are resolved by the view; here they travel as keys in `params`.
  const when: Params =
    at.day === today
      ? { whenKey: "budget.penalties.today", date: "" }
      : { whenKey: dated.weekday.key, date: dated.date };
  const withBlock = block !== null && blockKey !== undefined && minutes !== null;
  const timeOf = (iso: string) => localDayAndTime(new Date(iso), ctx.zone).time;
  const title: Text = withBlock
    ? {
        key: `budget.penalties.title.${blockKey}`,
        params: {
          ...when,
          minutes,
          block: block.title,
          ...(blockKey === "late_start" ? { whenKey: dated.weekday.key, date: dated.date } : {}),
        },
      }
    : {
        key: "budget.penalties.title.plain",
        params: { typeKey: `budget.penalties.type.${fault.type}`, ...when },
      };
  const fact: Text =
    withBlock && block.actualAt
      ? {
          key: `budget.penalties.fact.${blockKey}`,
          params: { from: timeOf(block.expectedAt), to: timeOf(block.actualAt) },
        }
      : { key: "budget.penalties.fact.plain", params: { date: dayMonth(at.day), time: at.time } };
  const reason = fault.reasonText?.trim() || null;
  const points = fault.points;
  return {
    id: fault.id,
    canAct: open,
    awaiting: fault.status === "pending_reason",
    status: fault.status,
    type: fault.type,
    week: weekLabel(fault.weekFirstDay ?? null, ctx.summary.weekFirstDay),
    points: faultPointsText(fault),
    title,
    fact,
    action: {
      key:
        fault.status === "pending_reason"
          ? "budget.penalties.action.answer"
          : "budget.penalties.action.add",
    },
    statusLine:
      fault.status === "pending_reason"
        ? {
            key: "budget.penalties.status.pending_reason",
            params: { points: fault.silentPoints ?? points },
          }
        : fault.status === "recorded"
          ? {
              key: "budget.penalties.status.recorded",
              params: {
                reason: reason ?? "",
                reasonKey: reason ? "" : "budget.penalties.status.no_reason",
                points,
                ...deadlineParams(deadline.day, deadline.time),
              },
            }
          : fault.status === "under_review"
            ? {
                key: "budget.penalties.status.under_review",
                params: {
                  reason: reason ?? "",
                  reasonKey: reason ? "" : "budget.penalties.status.no_reason",
                  count: fault.evidenceCount ?? 0,
                },
              }
            : finalLine(fault, reason !== null),
  };
}

function deadlineParams(day: string, time: string): Params {
  return { weekdayKey: dayWord(day).key, date: dayMonth(day), time };
}

function weekLabel(first: string | null, running: string): Text {
  if (!first) return { key: "budget.penalties.week.unknown" };
  return {
    key: first === running ? "budget.penalties.week.this" : "budget.penalties.week.other",
    params: { range: rangeLabel(first) },
  };
}

/** A final fault with `accepted` or `waived_system` counts for nothing; an under review one is "for now". */
function faultPointsText(fault: FaultEntry): Text {
  if (fault.status === "pending_reason")
    return {
      key: "budget.penalties.points.at_most",
      params: { points: fault.silentPoints ?? fault.points },
    };
  if (fault.status === "under_review") return { key: "budget.penalties.points.for_now" };
  if (
    fault.status === "final" &&
    (fault.outcome === "accepted" || fault.outcome === "waived_system")
  )
    return pointsText(0);
  return pointsText(fault.points);
}

function finalLine(fault: FaultEntry, hasReason: boolean): Text {
  const points = fault.points;
  const one = points === 1 ? "_one" : "";
  const withEvidence = (fault.evidenceCount ?? 0) > 0;
  switch (fault.outcome) {
    case "waived_system":
      return { key: "budget.penalties.status.final.waived_system" };
    case "accepted":
      return { key: "budget.penalties.status.final.accepted" };
    case "partly_accepted":
      return { key: `budget.penalties.status.final.partly_accepted${one}`, params: { points } };
    default:
      if (withEvidence)
        return { key: `budget.penalties.status.final.kept_evidence${one}`, params: { points } };
      if (hasReason && points < fault.weightSnapshot)
        return { key: `budget.penalties.status.final.reduced${one}`, params: { points } };
      return {
        key: `budget.penalties.status.final.${hasReason ? "kept_reason" : "kept_none"}${one}`,
        params: { points },
      };
  }
}

// ---------------------------------------------------------------- penalty weeks

export interface PenaltyRow {
  key: string;
  firstDay: string;
  title: Text;
  /** Parts of the sub-line, joined with " · " by the view. */
  sub: Text[];
  chip: Text;
  tone: "late" | "ok" | "soft";
  amount: string;
}

/** The weekly penalty rows, newest week first; category names fall back to the running cycle's. */
export function penaltyRows(
  weeks: WeeklyPenaltyRow[],
  categoryNames: Record<string, string>,
  zone: string,
): PenaltyRow[] {
  return [...weeks]
    .sort((a, b) => b.firstDay.localeCompare(a.firstDay))
    .map((w) => {
      const day = (iso: string) => dayMonth(localDayAndTime(new Date(iso), zone).day);
      const sub: Text[] = [];
      const one = w.points === 1 ? "_one" : "";
      if (w.tierPoints !== null)
        sub.push({
          key: `budget.penalties.week_sub.tier${one}`,
          params: { points: w.points, tier: w.tierPoints },
        });
      else if (w.points === 0 && w.waivedCount > 0)
        sub.push({ key: "budget.penalties.week_sub.waived", params: { points: 0 } });
      else
        sub.push({ key: `budget.penalties.week_sub.points${one}`, params: { points: w.points } });
      if (w.deductions.length > 0)
        sub.push({
          key: "budget.penalties.week_sub.deducted",
          params: {
            names: w.deductions
              .map((d) => d.categoryName ?? categoryNames[d.categoryId] ?? "")
              .filter((n) => n !== "")
              .join(", "),
          },
        });
      if (w.status === "due" || w.status === "suspended") {
        if (w.transferCode)
          sub.push({ key: "budget.penalties.week_sub.code", params: { code: w.transferCode } });
        if (w.status === "due" && w.dueDate)
          sub.push({ key: "budget.penalties.week_sub.due", params: { date: day(w.dueDate) } });
      } else if (w.status === "paid" && w.paidAt)
        sub.push({
          key: w.matchedReceiptId
            ? "budget.penalties.week_sub.paid_matched"
            : "budget.penalties.week_sub.paid",
          params: { date: day(w.paidAt) },
        });
      else sub.push({ key: "budget.penalties.week_sub.none" });
      return {
        key: w.weekId,
        firstDay: w.firstDay,
        title: { key: "budget.penalties.week.other", params: { range: rangeLabel(w.firstDay) } },
        sub,
        chip: { key: `budget.penalties.chip.${w.status}` },
        tone: w.status === "due" ? "late" : w.status === "suspended" ? "soft" : "ok",
        amount: formatVnd(w.issuedVnd),
      };
    });
}

// ---------------------------------------------------------------- over limit

export interface OverLimitRow {
  key: string;
  title: Text;
  sub: Text;
  chip: Text | null;
  /** The recorded-as-debt chip uses the late colours. */
  tone: "ok" | "late";
  amount: string;
}

/** The over-limit rows as the service lists them (newest cycle first). */
export function overLimitRows(items: OverLimitItem[]): OverLimitRow[] {
  return items.map((i) => ({
    key: `${i.cycleId}:${i.weekIndex}:${i.categoryId}`,
    title: {
      key: "budget.penalties.over.title",
      params: {
        category: i.categoryName,
        excess: formatVnd(i.excessVnd),
        range: rangeLabel(i.weekFirstDay),
      },
    },
    sub: {
      key: i.receiptCount === 1 ? "budget.penalties.over.sub_one" : "budget.penalties.over.sub",
      params: {
        limit: formatVnd(i.weeklyLimitVnd),
        spent: formatVnd(i.spentVnd),
        count: i.receiptCount,
        code: i.shortCode,
      },
    },
    tone: i.penaltyDebt ? "late" : "ok",
    chip: i.penaltyDebt
      ? { key: "budget.penalties.over.chip_debt" }
      : i.deductedFromWeekFirstDay
        ? {
            key: "budget.penalties.over.chip",
            params: { range: rangeLabel(i.deductedFromWeekFirstDay) },
          }
        : null,
    amount: `−${formatVnd(i.deductionVnd)}`,
  }));
}

// ---------------------------------------------------------------- catalogue, rules, reward

export interface CatalogueRow {
  key: string;
  name: Text;
  kinds: Text[];
  rule: Text;
}

/** The locale key of a service rule key such as `rules.evidence_rule.late_start`. */
export function ruleLocaleKey(ruleKey: string): string {
  return `budget.penalties.evidence_rule.${ruleKey.split(".").pop() ?? ruleKey}`;
}

/** A kind of evidence by fault type, with the generic wording as the fallback. */
export function kindText(faultType: string, kind: EvidenceKind): Text {
  return {
    key: `budget.penalties.kind.${faultType}.${kind}`,
    fallback: `budget.penalties.kind.${kind}`,
  };
}

export function catalogueRows(rows: EvidenceCatalogueRow[]): CatalogueRow[] {
  return rows.map((r) => ({
    key: r.key,
    name: { key: `budget.penalties.catalogue.row.${r.key}` },
    kinds: r.kinds.map((k) => kindText(r.faultType, k)),
    rule: { key: ruleLocaleKey(r.ruleKey) },
  }));
}

export interface RuleLine {
  label: Text;
  /** Parts of the value, joined with " · " by the view. */
  value: Text[];
}

/**
 * The four lines of "Penalty rules in force". A signed cycle shows the signed summary; an
 * unsigned one or no cycle shows the current settings under a late "Not signed yet" chip (L-12).
 */
export function ruleLines(
  contract: ContractStatus | null,
  current: CurrentRules,
  wantOrder: string[],
  categoryNames: Record<string, string>,
  zone: string,
): { chip: Text; tone: "ok" | "late"; lines: RuleLine[] } {
  const names = wantOrder.map((id) => categoryNames[id]).filter((n): n is string => !!n);
  const signed = contract && contract.state === "signed" ? contract : null;
  const thresholds = signed ? signed.thresholds : current.thresholds;
  const cap = signed ? signed.weeklyCapVnd : current.weeklyCapVnd;
  const unlock = signed ? signed.penaltySavingsUnlock : current.unlock;
  // A signed summary without tiers holds no cap either; a signed goal is VND digits, so anything
  // else is a placeholder. Current settings are never shown as signed values.
  const noTiers = signed !== null && thresholds.length === 0;
  const noUnlock = signed !== null && unlock.kind === "goal" && !/^\d+$/.test(unlock.value);
  const unrecorded: Text[] = [{ key: "budget.penalties.rules.unrecorded" }];
  const unlockValue =
    unlock.kind === "maturity_date"
      ? isoToDmy(unlock.value)
      : signed && unlock.kind === "goal"
        ? formatVnd(Number(unlock.value))
        : unlock.value;
  return {
    chip: signed
      ? {
          key: "budget.penalties.rules.signed",
          params: { date: dayMonth(localDayAndTime(new Date(signed.signedAt), zone).day) },
        }
      : { key: "budget.penalties.rules.unsigned" },
    tone: signed ? "ok" : "late",
    lines: [
      {
        label: { key: "budget.penalties.rules.tiers" },
        value: noTiers
          ? unrecorded
          : [...thresholds]
              .sort((a, b) => a.points - b.points)
              .map((t) => ({
                key: "budget.penalties.rules.tier",
                params: { points: t.points, amount: formatVnd(t.amountVnd) },
              })),
      },
      {
        label: { key: "budget.penalties.rules.cap" },
        value: noTiers
          ? unrecorded
          : [{ key: "budget.penalties.rules.plain", params: { value: formatVnd(cap) } }],
      },
      {
        label: { key: "budget.penalties.rules.deducted" },
        value: [
          {
            key:
              names.length > 0
                ? "budget.penalties.rules.deducted_value"
                : "budget.penalties.rules.deducted_want",
            params: { names: names.join(" → ") },
          },
        ],
      },
      {
        label: { key: "budget.penalties.rules.unlock" },
        value: noUnlock
          ? unrecorded
          : [
              {
                key: `budget.penalties.rules.unlock.${unlock.kind}`,
                params: { value: unlockValue },
              },
            ],
      },
    ],
  };
}

const isoToDmy = (value: string): string =>
  /^\d{4}-\d{2}-\d{2}/.test(value)
    ? `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}`
    : value;

export interface RewardModel {
  sentence: Text;
  percent: number;
  unlocked: { key: string; text: Text; amount: string }[];
}

/** The reward card: the streak sentence, the bar and the unlocked rows. */
export function rewardModel(
  rewards: RewardProgress,
  categoryNames: Record<string, string>,
  zone: string,
): RewardModel {
  const category = rewards.categoryId ? (categoryNames[rewards.categoryId] ?? null) : null;
  return {
    sentence: {
      key: category ? "budget.penalties.reward.sentence" : "budget.penalties.reward.sentence_fund",
      params: {
        streak: rewards.streakDays,
        next: rewards.nextUnlockDays,
        amount: formatVnd(rewards.amountVnd),
        category: category ?? "",
      },
    },
    percent: Math.max(
      0,
      Math.min(100, Math.round((rewards.streakDays / rewards.nextUnlockDays) * 100)),
    ),
    unlocked: rewards.unlocked.map((u) => ({
      key: u.weekId,
      text: {
        key: "budget.penalties.reward.unlocked",
        params: {
          date: dayMonth(localDayAndTime(new Date(u.unlockedAt), zone).day),
          days: u.streakDays,
        },
      },
      amount: formatVnd(u.amountVnd),
    })),
  };
}

// ---------------------------------------------------------------- the answer form

/**
 * Turns a text into words. A parameter named `<name>Key` holds a locale key and fills
 * `{name}`, and an empty key is skipped; `whenKey` with `date` makes "Thursday 26/11".
 */
export function renderText(
  translate: (key: string, params?: Params) => string,
  text: Text,
): string {
  const params: Params = {};
  for (const [name, value] of Object.entries(text.params ?? {})) {
    if (name.endsWith("Key")) {
      if (value === "") continue;
      const word = translate(String(value));
      const base = name.slice(0, -3);
      params[base] = base === "when" && text.params?.date ? `${word} ${text.params.date}` : word;
    } else params[name] = value;
  }
  const own = translate(text.key, params);
  return own === text.key && text.fallback ? translate(text.fallback, params) : own;
}

export const FILE_TYPES = ["image/jpeg", "image/png", "application/pdf"] as const;

export interface FileDraft {
  id: string;
  name: string;
  mimeType: string;
  /** Null for a refused file. */
  dataBase64: string | null;
  /** Locale key of the refusal (it takes `{mb}`); null when the file is valid. */
  refusalKey: string | null;
}

/** The pre-check of a file before it is sent: type and size only; the service checks again. */
export function precheckFile(
  file: { type: string; size: number },
  maxFileMb: number,
): string | null {
  if (!(FILE_TYPES as readonly string[]).includes(file.type))
    return "budget.penalties.file.refused_type";
  if (file.size > maxFileMb * 1024 * 1024) return "budget.penalties.file.refused_size";
  return null;
}

export interface AnswerDraft {
  reason: string;
  /** The chosen kind; null is "No evidence". */
  kind: EvidenceKind | null;
  files: FileDraft[];
}

export function emptyDraft(reason = ""): AnswerDraft {
  return { reason, kind: null, files: [] };
}

export const validFiles = (draft: AnswerDraft) => draft.files.filter((f) => f.dataBase64 !== null);

/** The draft of one fault; until the user edits it, it holds the reason the fault already has. */
export function draftFor(
  drafts: Record<string, AnswerDraft>,
  faults: FaultEntry[],
  faultId: string,
): AnswerDraft {
  return drafts[faultId] ?? emptyDraft(faults.find((f) => f.id === faultId)?.reasonText ?? "");
}

/** The drafts with one of them changed. */
export function patchDraft(
  drafts: Record<string, AnswerDraft>,
  faults: FaultEntry[],
  faultId: string,
  change: Partial<AnswerDraft>,
): Record<string, AnswerDraft> {
  return { ...drafts, [faultId]: { ...draftFor(drafts, faults, faultId), ...change } };
}

/** One hint line under the form (`role="status"`); a fault under review stays there. */
export function answerHint(draft: AnswerDraft, status?: FaultStatus): Text & { ok: boolean } {
  const review = status === "under_review";
  if (draft.reason.trim() === "") return { key: "budget.penalties.hint.need_reason", ok: false };
  if (draft.kind === null)
    return {
      key: `budget.penalties.hint.${review ? "review_reason_only" : "reason_only"}`,
      ok: true,
    };
  const count = validFiles(draft).length;
  return count > 0
    ? {
        key: `budget.penalties.hint.${review ? "review_files_ok" : "files_ok"}`,
        params: { count },
        ok: true,
      }
    : { key: "budget.penalties.hint.need_file", ok: false };
}

export const canSendAnswer = (draft: AnswerDraft) => answerHint(draft).ok;

export type AnswerResult = { ok: true } | { ok: false; errorKey: string };

const KNOWN_CODES = new Set<string>(AnswerFaultErrorCodeSchema.options);

/** Locale key of a refusal code; an unknown code uses the generic line. */
export function answerErrorKey(code: string): string {
  return KNOWN_CODES.has(code)
    ? `budget.penalties.send.error.${code.replace(/^rules\./, "")}`
    : "budget.penalties.send.error.generic";
}

/** Sends the reason and the evidence together, in one request. */
export async function submitAnswer(
  faultId: string,
  draft: AnswerDraft,
  doFetch: FetchLike = fetch,
): Promise<AnswerResult> {
  const failed = { ok: false, errorKey: answerErrorKey("") } as const;
  const files = validFiles(draft).map((f) => ({
    name: f.name,
    mimeType: f.mimeType,
    dataBase64: f.dataBase64 as string,
  }));
  const body = AnswerFaultRequestSchema.safeParse({
    reasonText: draft.reason.trim(),
    evidenceKind: files.length > 0 ? draft.kind : null,
    files,
  });
  if (!body.success) return failed;
  try {
    const res = await doFetch(`/api/faults/${encodeURIComponent(faultId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body.data),
    });
    const parsed = AnswerFaultResponseSchema.safeParse(await res.json());
    if (!parsed.success) return failed;
    if (parsed.data.ok) return res.ok ? { ok: true } : failed;
    return { ok: false, errorKey: answerErrorKey(parsed.data.error.code) };
  } catch {
    return failed;
  }
}
