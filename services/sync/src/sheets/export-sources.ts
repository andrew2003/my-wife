import {
  CurrentWeekResponseSchema,
  DayTimetableResponseSchema,
  SETTINGS,
  WeeklyReviewResponseSchema,
} from "@my-wife/contracts";
import type { ExportHistory, ExportTimetable } from "./sheet-export";

/** One day of the schedule service's day timetable. */
export type ExportDay = Extract<
  ReturnType<typeof DayTimetableResponseSchema.parse>,
  { ok: true }
>["data"];

/** A service this export reads from did not answer as its contract says. */
export class ExportSourceError extends Error {
  constructor(public readonly source: "schedule" | "budget") {
    super(`${source}_unavailable`);
  }
}

type BaseUrl = string | (() => string);
const resolve = (url: BaseUrl) => (typeof url === "function" ? url() : url);

async function read(
  fetchFn: typeof fetch,
  source: "schedule" | "budget",
  url: string,
  userId: string,
): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetchFn(url, { headers: { "x-user-id": userId } });
    if (res.status >= 500) throw new ExportSourceError(source);
    return { status: res.status, body: await res.json() };
  } catch {
    throw new ExportSourceError(source);
  }
}

const DAY_MS = 86_400_000;
const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const mondayOf = (date: string) =>
  addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/** `YYYY-MM-DD` of `at` in the zone; an unknown zone falls back to the default setting. */
function localDate(at: Date, zone: unknown): string {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  const fallback = SETTINGS["calendar.time_zone"].default as string;
  try {
    return format(typeof zone === "string" && zone ? zone : fallback);
  } catch {
    return format(fallback);
  }
}

/** Reads today, this week and the weekly review from the schedule service's internal routes. */
export function createTimetableSource(deps: {
  scheduleUrl: BaseUrl;
  identityUrl: BaseUrl;
  now(): Date;
  fetch?: typeof fetch;
}): (userId: string) => Promise<ExportTimetable> {
  const fetchFn = deps.fetch ?? fetch;
  return async (userId) => {
    const get = (path: string) =>
      read(fetchFn, "schedule", `${resolve(deps.scheduleUrl)}${path}`, userId);
    const settings = await read(
      fetchFn,
      "schedule",
      `${resolve(deps.identityUrl)}/settings`,
      userId,
    );
    const values = (settings.body as { data?: { values?: Record<string, unknown> } } | null)?.data
      ?.values;
    // Without the time zone the default applies, as in the schedule service.
    const today = localDate(deps.now(), values?.["calendar.time_zone"]);

    const day = async (date: string): Promise<ExportDay> => {
      const parsed = DayTimetableResponseSchema.safeParse(
        (await get(`/timetable-rows/day/${date}`)).body,
      );
      if (!parsed.success || !parsed.data.ok) throw new ExportSourceError("schedule");
      return parsed.data.data;
    };

    const current = await get("/weeks/current");
    let weekId: string | null = null;
    let firstDay = mondayOf(today);
    if (current.status !== 404) {
      const parsed = CurrentWeekResponseSchema.safeParse(current.body);
      if (!parsed.success || !parsed.data.ok) throw new ExportSourceError("schedule");
      const week = parsed.data.data.week;
      // The latest week may already be next week's plan; "this week" is the one holding today.
      if (today >= week.firstDay && today <= addDays(week.firstDay, 6)) {
        weekId = week.id;
        firstDay = week.firstDay;
      }
    }

    const week: ExportDay[] = [];
    for (let i = 0; i < 7; i++) week.push(await day(addDays(firstDay, i)));

    let review: ExportTimetable["review"] = null;
    if (weekId) {
      const parsed = WeeklyReviewResponseSchema.safeParse(
        (await get(`/weeks/${encodeURIComponent(weekId)}/review`)).body,
      );
      if (!parsed.success || !parsed.data.ok) throw new ExportSourceError("schedule");
      review = parsed.data.data.review;
    }
    return { today: week.find((d) => d.date === today) ?? (await day(today)), week, review };
  };
}

/** Reads `GET /budget/history/export` from the budget service. */
export function createHistorySource(
  budgetUrl: BaseUrl,
  fetchFn: typeof fetch = fetch,
): (userId: string) => Promise<ExportHistory> {
  return async (userId) => {
    const res = await read(
      fetchFn,
      "budget",
      `${resolve(budgetUrl)}/budget/history/export`,
      userId,
    );
    const body = res.body as { ok?: boolean; data?: Partial<ExportHistory> } | null;
    const data = body?.data;
    if (
      res.status !== 200 ||
      !body?.ok ||
      !Array.isArray(data?.weeks) ||
      !Array.isArray(data.cycles)
    ) {
      throw new ExportSourceError("budget");
    }
    return { weeks: data.weeks, cycles: data.cycles };
  };
}
