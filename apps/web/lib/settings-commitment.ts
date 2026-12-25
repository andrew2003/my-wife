import {
  BudgetSheetAccountsResponseSchema,
  BudgetSheetResponseSchema,
  ContractStatusResponseSchema,
  GetSettingsResponseSchema,
  ListRoutinesResponseSchema,
  RewardsResponseSchema,
  SETTINGS,
  TimetableRowsResponseSchema,
  WeekdaySchema,
  type BudgetSheetCategoryRow,
  type BudgetSheetCycle,
  type ContractStatus,
  type RoutineView,
  type Weekday,
} from "@my-wife/contracts";
import type { z } from "zod";
import { currentRules } from "./budget-penalties";
import { localDayAndTime } from "./dashboard";
import { translate, type Locale } from "./i18n";
import { formatVnd } from "./money-input";

/** The read-only commitment of Settings: every row is the value in force from its owner. */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface MonitoredRow {
  name: string;
  start: string;
  end: string;
  monitored: boolean;
  repeatDays: Weekday[];
}

/** A null field is a route that failed; its rows show "Try again". */
export interface CommitmentData {
  /** Null when no cycle is open. */
  contract: ContractStatus | null;
  sheet: { cycle: BudgetSheetCycle; categories: BudgetSheetCategoryRow[] } | null;
  /** The kind of each account of the accounts tab. */
  accountKinds: string[] | null;
  settings: Record<string, unknown> | null;
  /** `undefined` when the rewards route failed; null is the penalty savings fund. */
  rewardCategoryId: string | null | undefined;
  rows: MonitoredRow[] | null;
  routines: RoutineView[] | null;
}

export type CommitmentResult = { status: "ready"; data: CommitmentData } | { status: "error" };

async function read<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  url: string,
  schema: S,
): Promise<{ data: Extract<z.infer<S>, { ok: true }>["data"] } | null> {
  try {
    const res = await doFetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) return null;
    const body = parsed.data as { ok: boolean; data?: unknown };
    return body.ok ? { data: body.data as Extract<z.infer<S>, { ok: true }>["data"] } : null;
  } catch {
    return null;
  }
}

export async function loadCommitment(doFetch: FetchLike = fetch): Promise<CommitmentResult> {
  const [contract, sheet, accounts, settings, rewards, rows, routines] = await Promise.all([
    read(doFetch, "/api/contracts/status", ContractStatusResponseSchema),
    read(doFetch, "/api/budget/sheet", BudgetSheetResponseSchema),
    read(doFetch, "/api/budget/sheet?tab=accounts", BudgetSheetAccountsResponseSchema),
    read(doFetch, "/api/settings", GetSettingsResponseSchema),
    read(doFetch, "/api/rewards", RewardsResponseSchema),
    read(doFetch, "/api/timetable-rows", TimetableRowsResponseSchema),
    read(doFetch, "/api/routines", ListRoutinesResponseSchema),
  ]);
  if (!contract) return { status: "error" };
  return {
    status: "ready",
    data: {
      contract: contract.data,
      sheet: sheet ? { cycle: sheet.data.cycle, categories: sheet.data.tabs.categories } : null,
      accountKinds: accounts
        ? accounts.data.tabs.accounts.map((account) =>
            String(account.cells.find((c) => c.field === "kind")?.value ?? ""),
          )
        : null,
      settings: settings ? settings.data.values : null,
      rewardCategoryId: rewards ? rewards.data.categoryId : undefined,
      rows: rows ? rows.data.rows : null,
      routines: routines ? routines.data.routines : null,
    },
  };
}

export type RowId =
  "budget" | "accounts" | "tiers" | "order" | "reward" | "unlock" | "monitor" | "routines";

const LINKS: Record<RowId, { href: string; cta: "sheet" | "rules" | "schedule" | "routines" }> = {
  budget: { href: "/budget/sheet?tab=cycle", cta: "sheet" },
  accounts: { href: "/budget/sheet?tab=accounts", cta: "sheet" },
  tiers: { href: "/budget/sheet?tab=rules", cta: "rules" },
  order: { href: "/budget/sheet?tab=rules", cta: "rules" },
  reward: { href: "/budget/sheet?tab=rules", cta: "rules" },
  unlock: { href: "/budget/sheet?tab=rules", cta: "rules" },
  monitor: { href: "/schedule/timetable", cta: "schedule" },
  routines: { href: "/routines", cta: "routines" },
};

export interface CommitmentRow {
  id: RowId;
  label: string;
  /** Null when a route behind the row failed. */
  text: string | null;
  href: string;
  cta: string;
}

export interface CommitmentModel {
  title: string;
  chip: { text: string; tone: "ok" | "late" } | null;
  /** No cycle is open: one line, no rows. */
  empty: boolean;
  rows: CommitmentRow[];
}

/** "from Monday to Saturday", "on Monday, Wednesday and Friday" or "every day". */
export function dayRange(days: readonly Weekday[], locale: Locale): string {
  const order = WeekdaySchema.options;
  const sorted = order.filter((day) => days.includes(day));
  const name = (day: Weekday) => translate(locale, `settings.contract.day.${day}`);
  if (sorted.length === order.length) return translate(locale, "settings.contract.days.all");
  const [first, last] = [sorted[0], sorted[sorted.length - 1]];
  if (!first || !last) return "";
  if (sorted.length > 2 && order.indexOf(last) - order.indexOf(first) === sorted.length - 1)
    return translate(locale, "settings.contract.days.run", {
      first: name(first),
      last: name(last),
    });
  return translate(locale, "settings.contract.days.list", {
    days: joined(sorted.map(name), locale),
  });
}

/** "a", "a and b" or "a, b and c" with the word of the locale. */
function joined(parts: string[], locale: Locale): string {
  if (parts.length < 2) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} ${translate(locale, "settings.contract.and")} ${parts[parts.length - 1]}`;
}

const dayMonth = (isoDay: string) => `${isoDay.slice(8, 10)}/${isoDay.slice(5, 7)}`;

function setting<K extends keyof typeof SETTINGS>(
  values: Record<string, unknown>,
  key: K,
): (typeof SETTINGS)[K]["default"] {
  const parsed = SETTINGS[key].schema.safeParse(values[key]);
  return (parsed.success ? parsed.data : SETTINGS[key].default) as (typeof SETTINGS)[K]["default"];
}

export function commitmentModel(data: CommitmentData, locale: Locale): CommitmentModel {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, `settings.contract.${key}`, params);
  const count = (key: string, n: number) => t(`${key}.${n === 1 ? "one" : "other"}`, { count: n });
  const { contract, sheet, settings } = data;

  const title = sheet
    ? t("title", { first: dayMonth(sheet.cycle.firstDay), last: dayMonth(sheet.cycle.lastDay) })
    : t("title_plain");
  if (contract === null) return { title, chip: null, empty: true, rows: [] };

  const zone = setting(settings ?? {}, "calendar.time_zone");
  const chip: CommitmentModel["chip"] =
    contract.state === "signed"
      ? {
          text: t("signed", {
            date: dayMonth(localDayAndTime(new Date(contract.signedAt), zone).day),
          }),
          tone: "ok",
        }
      : { text: t("unsigned"), tone: "late" };

  // Signed values come from the contract; an unsigned cycle shows the settings in force.
  const rules =
    contract.state === "signed"
      ? {
          thresholds: contract.thresholds,
          weeklyCapVnd: contract.weeklyCapVnd,
          unlock: contract.penaltySavingsUnlock,
        }
      : settings
        ? currentRules(settings)
        : null;

  const budget = () => {
    if (!sheet) return null;
    const { cycle, categories } = sheet;
    const perWeek = cycle.weekSplit === "even" ? cycle.weekLimitsVnd[0] : undefined;
    return t(perWeek === undefined ? "budget.manual" : "budget.even", {
      total: formatVnd(cycle.totalVnd),
      weeks: count("weeks", cycle.weeks),
      perWeek: formatVnd(perWeek ?? 0),
      categories: count("categories", categories.length),
    });
  };

  const accounts = () => {
    const kinds = data.accountKinds;
    if (!kinds) return null;
    const parts = (["spending", "savings", "penalty_savings"] as const).flatMap((kind) => {
      const n = kinds.filter((k) => k === kind).length;
      return n > 0 ? [count(`accounts.${kind}`, n)] : [];
    });
    return parts.length > 0
      ? t("accounts.sentence", { list: joined(parts, locale) })
      : t("accounts.none");
  };

  const tiers = () => {
    if (!rules) return null;
    // A signed summary without tiers holds no cap either; current settings are not signed values.
    if (contract.state === "signed" && rules.thresholds.length === 0) return t("tiers_unrecorded");
    const list = [...rules.thresholds]
      .sort((a, b) => a.points - b.points)
      .map((tier) =>
        t(tier.points === 1 ? "tier.one" : "tier.other", {
          points: tier.points,
          amount: formatVnd(tier.amountVnd),
        }),
      );
    return t("tiers", { list: list.join(" · "), cap: formatVnd(rules.weeklyCapVnd) });
  };

  const order = () => {
    if (!settings || !sheet) return null;
    const names = setting(settings, "penalty.want_deduction_order").flatMap((id) => {
      const category = sheet.categories.find((c) => c.entityId === id);
      const name = category?.cells.find((c) => c.field === "name")?.value;
      return typeof name === "string" ? [name] : [];
    });
    return names.length > 0 ? t("order", { names: names.join(" → ") }) : t("order.want");
  };

  const reward = () => {
    if (!settings || data.rewardCategoryId === undefined) return null;
    return t(data.rewardCategoryId === null ? "reward.fund" : "reward.category", {
      days: setting(settings, "reward.clean_streak_days"),
      amount: formatVnd(setting(settings, "reward.unlock_amount_vnd")),
    });
  };

  const unlock = () => {
    if (!rules || !settings) return null;
    const { kind, value } = rules.unlock;
    const shown =
      kind === "maturity_date" && /^\d{4}-\d{2}-\d{2}/.test(value)
        ? `${dayMonth(value)}/${value.slice(0, 4)}`
        : kind === "goal" && /^\d+$/.test(value)
          ? formatVnd(Number(value))
          : value;
    const unrecorded = contract.state === "signed" && kind === "goal" && !/^\d+$/.test(value);
    const condition = unrecorded ? t("unlock.unrecorded") : t(`unlock.${kind}`, { value: shown });
    return `${condition} ${t("unlock.early", {
      percent: setting(settings, "penalty.withdrawal_extra_percent"),
    })}`;
  };

  const monitor = () => {
    if (!data.rows || !settings) return null;
    const clauses = data.rows
      .filter((row) => row.monitored)
      .map((row) => `${row.name} ${row.start} – ${row.end} ${dayRange(row.repeatDays, locale)}`);
    if (clauses.length === 0) return t("monitor.none");
    const camera = setting(settings, "monitor.supervision_level") === "full";
    return t(camera ? "monitor.camera" : "monitor.no_camera", { clauses: clauses.join("; ") });
  };

  const routines = () => {
    if (!data.routines) return null;
    const committed = data.routines.filter((r) => r.level === "commit");
    if (committed.length === 0) return t("routines.none");
    return committed
      .map((r) => {
        const key = `routine_name.${r.id}`;
        const byId = t(key);
        const name =
          r.name ?? (byId === `settings.contract.${key}` ? t(`routine_name.${r.kind}`) : byId);
        return t("routines.item", {
          name,
          time: r.inForce.time,
          method: t(`method.${r.inForce.method}`),
          grace: count("minutes", r.inForce.graceMinutes),
        });
      })
      .join(" ");
  };

  const builders: Record<RowId, () => string | null> = {
    budget,
    accounts,
    tiers,
    order,
    reward,
    unlock,
    monitor,
    routines,
  };
  return {
    title,
    chip,
    empty: false,
    rows: (Object.keys(LINKS) as RowId[]).map((id) => ({
      id,
      label: t(`row.${id}`),
      text: builders[id](),
      href: LINKS[id].href,
      cta: t(`edit.${LINKS[id].cta}`),
    })),
  };
}
