import type { CalendarReconciliation, Weekday } from "@my-wife/contracts";
import type {
  ProviderEvent,
  ProviderReconciliation,
  ReconciliationReport,
} from "./calendar-reconciliation";

export type WeekSettings = { timeZone: string; weekStartDay: Weekday };

export type LocalWeek = { firstDay: string; lastDay: string; timeZone: string };

const DAYS: Weekday[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const DAY_MS = 24 * 60 * 60 * 1000;

const localDate = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone }).format(at);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The seven local days of the week that holds `at`. */
export function weekOf(at: Date, settings: WeekSettings): LocalWeek {
  const today = localDate(at, settings.timeZone);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const firstDay = addDays(today, -((weekday - DAYS.indexOf(settings.weekStartDay) + 7) % 7));
  return { firstDay, lastDay: addDays(firstDay, 6), timeZone: settings.timeZone };
}

type Week = NonNullable<NonNullable<CalendarReconciliation["providers"]["google"]>["week"]>;

/**
 * This week's counts per kind: of the web (no row), or of the events a provider holds, with the
 * cells that still differ. An event whose entity is no longer scheduled has no kind; it shows in
 * the horizon totals only.
 */
export function kindWeek(
  report: ReconciliationReport,
  row: undefined,
  week: LocalWeek,
): CalendarReconciliation["web"];
export function kindWeek(
  report: ReconciliationReport,
  row: ProviderReconciliation,
  week: LocalWeek,
): Week;
export function kindWeek(
  report: ReconciliationReport,
  row: ProviderReconciliation | undefined,
  week: LocalWeek,
): CalendarReconciliation["web"] | Week {
  const inWeek = (e: { startsAt: string }) => {
    const day = localDate(new Date(e.startsAt), week.timeZone);
    return day >= week.firstDay && day <= week.lastDay;
  };
  const kindOf = (id: string) => report.kinds[id];
  const tally = (events: Pick<ProviderEvent, "id" | "startsAt" | "reminderMinutes">[]) => {
    const here = events.filter(inWeek);
    return {
      blocks: here.filter((e) => kindOf(e.id) === "block").length,
      routines: here.filter((e) => kindOf(e.id) === "routine").length,
      reminders: here.filter((e) => kindOf(e.id) && e.reminderMinutes).length,
    };
  };
  if (!row) {
    const web = tally(report.items);
    return { ...web, reminders: report.reminders ? web.reminders : null };
  }
  const held = row.held ?? [];
  const counts = tally(held);
  const differs = { blocks: false, routines: false, reminders: false };
  for (const id of row.open ?? []) {
    const web = report.items.find((e) => e.id === id);
    const theirs = held.find((e) => e.id === id);
    const kind = kindOf(id);
    if (!kind || ![web, theirs].some((e) => e && inWeek(e))) continue;
    differs[kind === "block" ? "blocks" : "routines"] = true;
    if ((web?.reminderMinutes ?? 0) !== (theirs?.reminderMinutes ?? 0)) differs.reminders = true;
  }
  const cell = (key: keyof typeof differs) => ({ count: counts[key], differs: differs[key] });
  return {
    blocks: cell("blocks"),
    routines: cell("routines"),
    reminders: report.reminders ? cell("reminders") : null,
  };
}
