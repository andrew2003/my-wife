import { DaysResponseSchema, SETTINGS, type SettingKey } from "@my-wife/contracts";
import type { CalendarSource } from "./calendar-coordinator";
import { weekOf, type WeekSettings } from "./calendar-week";

/** A fixed address, or one read per request (the dev runner picks its ports at start). */
export type ServiceUrl = string | (() => string);

const resolve = (url: ServiceUrl) => (typeof url === "function" ? url() : url);

/** Reads one of the user's settings from identity; a missing or unreadable value is the default. */
export type SettingsReader = <T>(userId: string, key: SettingKey) => Promise<T>;

/**
 * Settings from `GET /settings` of identity. It throws while identity cannot answer, so nothing
 * is written to a calendar on defaults the user may have changed.
 */
export function createSyncSettingsReader(
  identityUrl: ServiceUrl,
  fetchFn: typeof fetch,
): SettingsReader {
  return async <T>(userId: string, key: SettingKey) => {
    const res = await fetchFn(`${resolve(identityUrl)}/settings`, {
      headers: { "x-user-id": userId },
    });
    if (!res.ok) throw new Error("settings_unavailable");
    const body = (await res.json()) as { data?: { values?: Record<string, unknown> } };
    if (!body.data?.values) throw new Error("settings_unavailable");
    const parsed = SETTINGS[key].schema.safeParse(body.data.values[key]);
    return (parsed.success ? parsed.data : SETTINGS[key].default) as T;
  };
}

export async function weekSettingsOf(
  settings: SettingsReader,
  userId: string,
): Promise<WeekSettings> {
  return {
    timeZone: await settings(userId, "calendar.time_zone"),
    weekStartDay: await settings(userId, "calendar.week_start_day"),
  };
}

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * The blocks of the active week and of `sync.calendar_horizon_weeks` ahead, from the timetable
 * of the schedule service. An entry keeps the id of its task or routine occurrence.
 */
export function createScheduleSource(deps: {
  scheduleUrl: ServiceUrl;
  settings: SettingsReader;
  fetch: typeof fetch;
}): (userId: string, now: Date) => Promise<CalendarSource[]> {
  return async (userId, now) => {
    const week = await weekSettingsOf(deps.settings, userId);
    const weeks = await deps.settings<number>(userId, "sync.calendar_horizon_weeks");
    const maxDays = await deps.settings<number>(userId, "schedule.days_range_max_days");
    const end = now.getTime() + weeks * 7 * DAY_MS;
    const last = weekOf(new Date(end), week);
    const taken = new Set<string>();
    const out: CalendarSource[] = [];
    for (let from = weekOf(now, week).firstDay; from <= last.lastDay;) {
      const to = [addDays(from, maxDays - 1), last.lastDay].sort()[0]!;
      const res = await deps.fetch(
        `${resolve(deps.scheduleUrl)}/timetable-rows/days?from=${from}&to=${to}`,
        { headers: { "x-user-id": userId } },
      );
      // An unreadable schedule is never read as an empty one: that would delete every event.
      const body = res.ok ? DaysResponseSchema.safeParse(await res.json()) : undefined;
      if (!body?.success || !body.data.ok) throw new Error("schedule_unavailable");
      for (const day of body.data.data.days) {
        for (const block of day.blocks) {
          const { id: occurrence, startsAt, endsAt } = block.occurrence;
          if (Date.parse(startsAt) >= end) continue;
          const id = occurrence && !taken.has(occurrence) ? occurrence : `${block.id}:${day.date}`;
          taken.add(id);
          const kind = block.type === "routine_block" ? "routine" : "block";
          out.push({ id, kind, title: block.name, startsAt, endsAt });
        }
      }
      from = addDays(to, 1);
    }
    return out;
  };
}
