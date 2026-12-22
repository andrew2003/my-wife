import {
  CalendarReconciliationResponseSchema,
  CalendarScreenReturnQuerySchema,
  CalendarStatusResponseSchema,
  DisconnectCalendarResponseSchema,
  GetSettingsResponseSchema,
  SETTINGS,
  SyncCalendarNowResponseSchema,
  UpdateSettingResponseSchema,
  type CalendarProvider,
  type CalendarReconciliation,
  type CalendarStatusResponse,
  type Weekday,
} from "@my-wife/contracts";
import type { z } from "zod";
import { connectApple, connectErrorKey, startGoogle, type Outcome } from "./onboarding-connect";
import { loadDays, safeZone, shiftDay, weekStart } from "./schedule-screen";

/** The calendar connection screen: its reads, its actions and what the table and note say. */

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const PROVIDERS = ["google", "apple"] as const satisfies readonly CalendarProvider[];
/** The pills of the artboard; the saved interval may be any other number. */
export const INTERVAL_CHOICES = [5, 15, 30, 60] as const;
export const CONTENT_KINDS = ["blocks", "routines", "reminders"] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

export interface CalendarContent {
  blocks: boolean;
  routines: boolean;
  reminder_minutes: number;
}
export interface CalendarSettings {
  intervalMinutes: number;
  content: CalendarContent;
  timeZone: string;
  weekStartDay: Weekday;
}
export type CalendarStatus = Extract<CalendarStatusResponse, { ok: true }>["data"];
export interface WeekCounts {
  blocks: number;
  routines: number;
}
export interface CalendarSync {
  status: CalendarStatus;
  /** Null when there is nothing to compare. */
  reconciliation: CalendarReconciliation | null;
  /** This week's events on the web, read only while there is no reconciliation. */
  days: WeekCounts | null;
}
export interface CalendarData extends CalendarSync {
  settings: CalendarSettings;
}

/** The data of a successful reply that matches its contract schema; `ok: false` otherwise. */
async function request<S extends z.ZodTypeAny>(
  doFetch: FetchLike,
  schema: S,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ ok: true; data: Extract<z.infer<S>, { ok: true }>["data"] } | { ok: false }> {
  try {
    const res = await doFetch(url, {
      method,
      cache: "no-store",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!res.ok) return { ok: false };
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) return { ok: false };
    const value = parsed.data as { ok: boolean; data?: unknown };
    return value.ok
      ? { ok: true, data: value.data as Extract<z.infer<S>, { ok: true }>["data"] }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

function parseSettings(values: Record<string, unknown>): CalendarSettings {
  const interval = SETTINGS["sync.calendar_auto_interval_minutes"];
  const content = SETTINGS["sync.calendar_content"];
  const zone = SETTINGS["calendar.time_zone"];
  const start = SETTINGS["calendar.week_start_day"];
  const read = <T>(
    key: string,
    def: { schema: z.ZodType<T, z.ZodTypeDef, unknown>; default: unknown },
  ): T => {
    const parsed = def.schema.safeParse(values[key]);
    return parsed.success ? parsed.data : (def.default as T);
  };
  return {
    intervalMinutes: read<number>("sync.calendar_auto_interval_minutes", interval),
    content: read<CalendarContent>("sync.calendar_content", content),
    timeZone: safeZone(read<string>("calendar.time_zone", zone)),
    weekStartDay: read<Weekday>("calendar.week_start_day", start),
  };
}

export function localDay(atMs: number, zone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(atMs);
}

/** This week's events by kind, with the same kind rule as `sync`. */
async function weekCounts(
  settings: CalendarSettings,
  nowMs: number,
  doFetch: FetchLike,
): Promise<WeekCounts | null> {
  const from = weekStart(localDay(nowMs, settings.timeZone), settings.weekStartDay);
  const days = await loadDays({ from, to: shiftDay(from, 6) }, doFetch);
  if (days.status !== "ready") return null;
  const blocks = days.data.days.flatMap((day) => day.blocks);
  const routines = blocks.filter((b) => b.type === "routine_block").length;
  return { blocks: blocks.length - routines, routines };
}

/** The status, the comparison and, without a comparison, the web counts; null on any failure. */
export async function readSync(
  settings: CalendarSettings,
  nowMs: number,
  doFetch: FetchLike = fetch,
): Promise<CalendarSync | null> {
  const [status, compared] = await Promise.all([
    request(doFetch, CalendarStatusResponseSchema, "GET", "/api/sync/calendar/status"),
    request(
      doFetch,
      CalendarReconciliationResponseSchema,
      "GET",
      "/api/sync/calendar/reconciliation",
    ),
  ]);
  if (!status.ok || !compared.ok) return null;
  return withDays(settings, status.data, compared.data, nowMs, doFetch);
}

export async function withDays(
  settings: CalendarSettings,
  status: CalendarStatus,
  reconciliation: CalendarReconciliation | null,
  nowMs: number,
  doFetch: FetchLike = fetch,
): Promise<CalendarSync | null> {
  if (reconciliation) return { status, reconciliation, days: null };
  const days = await weekCounts(settings, nowMs, doFetch);
  return days && { status, reconciliation, days };
}

export async function loadCalendarConnect(
  nowMs: number,
  doFetch: FetchLike = fetch,
): Promise<CalendarData | null> {
  const reply = await request(doFetch, GetSettingsResponseSchema, "GET", "/api/settings");
  if (!reply.ok) return null;
  const settings = parseSettings(reply.data.values);
  const sync = await readSync(settings, nowMs, doFetch);
  return sync && { settings, ...sync };
}

export const anyConnected = (status: CalendarStatus) => PROVIDERS.some((p) => status[p].connected);

export const kindEnabled = (content: CalendarContent, kind: ContentKind) =>
  kind === "reminders" ? content.reminder_minutes > 0 : content[kind];

/** Reminders on takes the registry default; a stored lead time is otherwise left alone. */
export function toggleContent(content: CalendarContent, kind: ContentKind): CalendarContent {
  if (kind !== "reminders") return { ...content, [kind]: !content[kind] };
  const fallback = SETTINGS["sync.calendar_content"].default.reminder_minutes;
  return { ...content, reminder_minutes: content.reminder_minutes > 0 ? 0 : fallback };
}

export interface Cell {
  tone: "plain" | "ok" | "warn" | "muted";
  /** Locale key below `calendar_connect.`. */
  key: string;
  count?: number;
}
export interface TableRow {
  kind: ContentKind;
  web: Cell;
  google: Cell;
  apple: Cell;
}

const muted = (key: string): Cell => ({ tone: "muted", key });

function webCount({ settings, reconciliation, days }: CalendarData, kind: ContentKind): number {
  const stored = reconciliation?.web[kind];
  if (stored !== undefined && stored !== null) return stored;
  const counts = reconciliation?.web ?? days;
  if (!counts) return 0;
  if (kind !== "reminders") return counts[kind];
  const { content } = settings;
  return (content.blocks ? counts.blocks : 0) + (content.routines ? counts.routines : 0);
}

function providerCell(data: CalendarData, provider: CalendarProvider, kind: ContentKind): Cell {
  if (!data.status[provider].connected) return muted("cell.not_connected");
  const compared = data.reconciliation?.providers[provider];
  if (!compared) return muted("cell.not_compared");
  if (compared.failed || !compared.week) return { tone: "warn", key: "cell.failed" };
  const cell = compared.week[kind];
  if (!cell) return muted("cell.not_compared");
  return cell.differs
    ? { tone: "warn", key: "cell.differs", count: cell.count }
    : { tone: "ok", key: "cell.matches", count: cell.count };
}

export function tableRows(data: CalendarData): TableRow[] {
  return CONTENT_KINDS.map((kind) => {
    if (!kindEnabled(data.settings.content, kind)) {
      const off = muted("cell.off");
      return { kind, web: off, google: off, apple: off };
    }
    return {
      kind,
      web: { tone: "plain", key: "cell.events", count: webCount(data, kind) },
      google: providerCell(data, "google", kind),
      apple: providerCell(data, "apple", kind),
    };
  });
}

export interface NotePart {
  key: string;
  count?: number;
  providers?: CalendarProvider[];
}
export interface Note {
  tone: "ok" | "warn";
  at: string;
  parts: NotePart[];
}

/** The pill under the table. It covers the whole horizon, not only the week of the cells. */
export function noteOf(data: CalendarData, justCompared: boolean): Note | null {
  const { reconciliation, status } = data;
  if (!reconciliation) return null;
  const compared = PROVIDERS.flatMap((provider) => {
    const row = reconciliation.providers[provider];
    return status[provider].connected && row ? [{ provider, row }] : [];
  });
  if (compared.length === 0) return null;
  const at = reconciliation.at;
  const failed = compared.filter((c) => c.row.failed).map((c) => c.provider);
  const total = (pick: "remaining" | "repaired") =>
    compared.reduce((sum, c) => sum + c.row[pick], 0);
  const remaining = total("remaining");
  if (failed.length > 0 || remaining > 0) {
    const parts: NotePart[] = [];
    if (failed.length > 0) parts.push({ key: "note.failed", providers: failed });
    if (remaining > 0) parts.push({ key: "note.remaining", count: remaining });
    return { tone: "warn", at, parts };
  }
  const repaired = total("repaired");
  if (repaired > 0) {
    return { tone: "ok", at, parts: [{ key: "note.repaired", count: repaired }] };
  }
  return { tone: "ok", at, parts: [{ key: justCompared ? "note.now" : "note.at" }] };
}

export interface Stamp {
  day: "today" | "yesterday" | "tomorrow" | "date";
  /** `HH:MM`. */
  time: string;
  /** `DD/MM`. */
  date: string;
}

/** A UTC instant as a day word and clock time in the user's zone. */
export function stampOf(iso: string, nowMs: number, zone: string): Stamp {
  const at = Date.parse(iso);
  const day = localDay(at, zone);
  const today = localDay(nowMs, zone);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
  const word =
    day === today
      ? "today"
      : day === shiftDay(today, -1)
        ? "yesterday"
        : day === shiftDay(today, 1)
          ? "tomorrow"
          : "date";
  return { day: word, time, date: `${day.slice(8)}/${day.slice(5, 7)}` };
}

export async function changeInterval(
  minutes: number,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  const reply = await request(doFetch, UpdateSettingResponseSchema, "PUT", "/api/settings", {
    key: "sync.calendar_auto_interval_minutes",
    value: minutes,
  });
  return reply.ok;
}

/** "Sync now" for one provider or all; null when the request itself was refused. */
async function syncNow(provider: CalendarProvider | undefined, doFetch: FetchLike) {
  const reply = await request(
    doFetch,
    SyncCalendarNowResponseSchema,
    "POST",
    "/api/sync/calendar/now",
    provider ? { provider } : {},
  );
  return reply.ok ? reply.data.results : null;
}

export async function syncCalendar(
  provider: CalendarProvider,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  const results = await syncNow(provider, doFetch);
  return results?.find((r) => r.provider === provider)?.ok === true;
}

export interface ContentResult {
  saved: boolean;
  /** False when the sync request after the save was refused as a whole. */
  synced: boolean;
  /** Providers whose sync after the save failed. */
  failed: CalendarProvider[];
}

/** Saves what to sync, then makes one sync of every calendar when any is connected. */
export async function changeContent(
  content: CalendarContent,
  connected: boolean,
  doFetch: FetchLike = fetch,
): Promise<ContentResult> {
  const reply = await request(doFetch, UpdateSettingResponseSchema, "PUT", "/api/settings", {
    key: "sync.calendar_content",
    value: content,
  });
  if (!reply.ok) return { saved: false, synced: false, failed: [] };
  if (!connected) return { saved: true, synced: true, failed: [] };
  const results = await syncNow(undefined, doFetch);
  return {
    saved: true,
    synced: results !== null,
    failed: (results ?? []).filter((r) => !r.ok).map((r) => r.provider),
  };
}

export async function disconnectCalendar(
  provider: CalendarProvider,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  const url = `/api/sync/calendar/connections/${provider}`;
  return (await request(doFetch, DisconnectCalendarResponseSchema, "DELETE", url)).ok;
}

export async function compareAgain(
  doFetch: FetchLike = fetch,
): Promise<{ ok: true; reconciliation: CalendarReconciliation | null } | { ok: false }> {
  const url = "/api/sync/calendar/compare";
  const reply = await request(doFetch, CalendarReconciliationResponseSchema, "POST", url);
  return reply.ok ? { ok: true, reconciliation: reply.data } : { ok: false };
}

export const connectGoogle = (doFetch: FetchLike = fetch): Promise<Outcome<{ url: string }>> =>
  startGoogle(doFetch, "calendar");

/** Connects Apple (the test event is written by `sync`), then syncs it at once. */
export async function connectAppleAndSync(
  appleId: string,
  appPassword: string,
  doFetch: FetchLike = fetch,
): Promise<Outcome<{ synced: boolean }>> {
  const connected = await connectApple(appleId, appPassword, doFetch);
  if (!connected.ok) return connected;
  return { ok: true, synced: await syncCalendar("apple", doFetch) };
}

/** The query Google sends the browser back to this screen with, or null. */
export function readScreenReturn(
  search: string,
): { connected: boolean; errorKey: string | null } | null {
  const query = CalendarScreenReturnQuerySchema.safeParse(
    Object.fromEntries(new URLSearchParams(search)),
  );
  if (!query.success) return null;
  const { result, reason } = query.data;
  const connected = result === "connected";
  return {
    connected,
    errorKey: connected ? null : connectErrorKey(`calendar.${reason ?? "link_failed"}`),
  };
}
