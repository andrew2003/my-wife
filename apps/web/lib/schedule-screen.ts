import {
  CalendarStatusResponseSchema,
  DayTimetableResponseSchema,
  DaysResponseSchema,
  FINISH_EARLY_ERROR_CODES,
  GetSettingsResponseSchema,
  LEAVE_ERROR_CODES,
  SETTINGS,
  SyncStatusResponseSchema,
  type Weekday,
} from "@my-wife/contracts";
import { z } from "zod";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

type DaysData = Extract<z.infer<typeof DaysResponseSchema>, { ok: true }>["data"];
type DayData = Extract<z.infer<typeof DayTimetableResponseSchema>, { ok: true }>["data"];
export type DayBlock = DayData["blocks"][number];
export type DayEntry = DaysData["days"][number];
export type BlockState = DayBlock["occurrence"]["state"];
export type DayOutcome = DayEntry["outcome"];
export type { DaysData, DayData };

export type Loadable<T> =
  { status: "loading" } | { status: "ready"; data: T } | { status: "error" };

export const SCHEDULE_TABS = ["today", "week", "month", "review"] as const;
export type ScheduleTab = (typeof SCHEDULE_TABS)[number];

/** The tab of `?tab=`; anything else is the today tab. */
export function parseTab(raw: string | undefined): ScheduleTab {
  return SCHEDULE_TABS.find((t) => t === raw) ?? "today";
}

// ---------------------------------------------------------------------------------------------
// Calendar arithmetic on `YYYY-MM-DD` strings (pure; the clock is always a parameter).
// ---------------------------------------------------------------------------------------------

export const WEEKDAYS: readonly Weekday[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const WEEKDAY_SHORT = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const DAY_MS = 86_400_000;

const utc = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function shiftDay(day: string, days: number): string {
  return isoDay(utc(day) + days * DAY_MS);
}

/** 0 = Sunday .. 6 = Saturday. */
export function weekdayIndex(day: string): number {
  return new Date(utc(day)).getUTCDay();
}

/** The first day of the week that holds `day`, from the `calendar.week_start_day` setting. */
export function weekStart(day: string, startDay: Weekday): string {
  const back = (weekdayIndex(day) - WEEKDAYS.indexOf(startDay) + 7) % 7;
  return shiftDay(day, -back);
}

export function weekDaysOf(day: string, startDay: Weekday): string[] {
  const first = weekStart(day, startDay);
  return Array.from({ length: 7 }, (_, i) => shiftDay(first, i));
}

/** The 42 days (six weeks) of the month grid of `day`, starting on the week start. */
export function monthGrid(day: string, startDay: Weekday): string[] {
  const first = weekStart(`${day.slice(0, 7)}-01`, startDay);
  return Array.from({ length: 42 }, (_, i) => shiftDay(first, i));
}

export function gridRange(day: string, startDay: Weekday): { from: string; to: string } {
  const grid = monthGrid(day, startDay);
  return { from: grid[0] as string, to: grid[41] as string };
}

/** Locale key suffix of a `YYYY-MM-DD` day: `mon` .. `sun`. */
export function weekdayKey(day: string): (typeof WEEKDAY_SHORT)[number] {
  return WEEKDAY_SHORT[weekdayIndex(day)] as (typeof WEEKDAY_SHORT)[number];
}

/** The local `HH:MM` of a UTC instant in a time zone. */
export function localHm(iso: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: safeZone(zone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("hour")}:${get("minute")}`;
}

export function safeZone(zone: string): string {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

const minutesOf = (hm: string) => {
  const [h = "0", m = "0"] = hm.split(":");
  return Number(h) * 60 + Number(m);
};

// ---------------------------------------------------------------------------------------------
// Presentation of one block (decided here, not in the view, so it is testable).
// ---------------------------------------------------------------------------------------------

export type RowKind = "done" | "late" | "now" | "next";

/** The row style of a block state, as on the canvas. */
export function blockKind(state: BlockState): RowKind {
  switch (state) {
    case "done":
    case "finished_early":
      return "done";
    case "missed":
    case "leave_requested":
    case "leave_granted":
      return "late";
    case "in_progress":
      return "now";
    default:
      return "next";
  }
}

/** The colour of a week block: a block done late counts as late. */
export function weekKind(occ: Pick<DayBlock["occurrence"], "state" | "minutesLate">): RowKind {
  return occ.state === "done" && (occ.minutesLate ?? 0) > 0 ? "late" : blockKind(occ.state);
}

export interface Text {
  key: string;
  params: Record<string, string | number>;
}

/** Locale key of the state chip of a row. */
export function chipKey(state: BlockState): string {
  switch (state) {
    case "done":
      return "schedule.chip.done";
    case "missed":
    case "leave_requested":
    case "leave_granted":
      return "schedule.chip.not_done";
    case "in_progress":
      return "schedule.chip.in_progress";
    case "finished_early":
      return "schedule.chip.finished_early";
    default:
      return "schedule.chip.upcoming";
  }
}

const isLeave = (s: BlockState) => s === "leave_requested" || s === "leave_granted";

/** The sub-line under the title of a row. */
export function blockNote(block: DayBlock, zone: string): Text {
  const { occurrence: occ } = block;
  const late = occ.minutesLate ?? 0;
  if (isLeave(occ.state)) return { key: "schedule.note.leave_requested", params: {} };
  const routine = occ.routine;
  if (block.type === "routine_block" || routine) {
    if (late > 0) return { key: "schedule.note.late", params: { minutes: late } };
    if (occ.state === "done") return { key: "schedule.note.routine_on_time", params: {} };
    if (routine?.checkinKind === "reminder_only")
      return { key: "schedule.note.routine_reminder", params: {} };
    if (routine?.reminderAt && routine.checkinKind !== "wake_photo") {
      const time = localHm(routine.reminderAt, zone);
      return { key: "schedule.note.reminder_at", params: { time } };
    }
    return { key: "schedule.note.routine", params: {} };
  }
  if (late > 0) return { key: "schedule.note.late", params: { minutes: late } };
  const minutes = Math.max(0, minutesOf(block.end) - minutesOf(block.start));
  return block.monitored
    ? { key: "schedule.note.minutes_monitored", params: { minutes } }
    : { key: "schedule.note.minutes", params: { minutes } };
}

export interface MonitoringContext {
  /** The device has a camera the browser can open. */
  hasCamera: boolean;
  /** `monitor.supervision_level`. */
  supervision: string;
  zone: string;
}

/** The "Monitoring" line of the details card. */
export function monitoringText(block: DayBlock, ctx: MonitoringContext): Text {
  const routine = block.occurrence.routine;
  if (routine) {
    if (routine.checkinKind === "wake_photo")
      return { key: "schedule.monitoring.wake_photo", params: {} };
    if (routine.checkinKind === "reminder_only")
      return { key: "schedule.monitoring.reminder_only", params: {} };
    if (routine.reminderAt) {
      const time = localHm(routine.reminderAt, ctx.zone);
      return { key: "schedule.monitoring.reminder_at", params: { time } };
    }
    return { key: "schedule.monitoring.none", params: {} };
  }
  if (!block.monitored) return { key: "schedule.monitoring.none", params: {} };
  // "Without camera" is shown only when the device has no camera or supervision is not `full`.
  return ctx.hasCamera && ctx.supervision === "full"
    ? { key: "schedule.monitoring.camera_on_device", params: {} }
    : { key: "schedule.monitoring.without_camera", params: {} };
}

/** The "Repeats" line: every day, a range of at least three days, or a list (short day names). */
export function repeatText(repeatDays: string[]): Text {
  const order = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const days = order.filter((d) => repeatDays.includes(d));
  if (days.length === 0) return { key: "schedule.repeat.none", params: {} };
  if (days.length === 7) return { key: "schedule.repeat.every_day", params: {} };
  const short = (d: string) => d.slice(0, 3);
  const first = order.indexOf(days[0] as string);
  const contiguous = days.every((d, i) => order.indexOf(d) === first + i);
  if (days.length >= 3 && contiguous) {
    return {
      key: "schedule.repeat.range",
      params: { from: short(days[0] as string), to: short(days[days.length - 1] as string) },
    };
  }
  return { key: "schedule.repeat.list", params: { days: days.map(short).join(",") } };
}

/** "Finished early" is offered on the running task block only. */
export function canFinishEarly(block: DayBlock): boolean {
  return (
    block.type === "task" &&
    block.occurrence.state === "in_progress" &&
    block.occurrence.id !== null
  );
}

/** "Ask for leave" is offered on a task block that has not started (Q-T). */
export function canAskLeave(block: DayBlock, nowMs: number): boolean {
  return (
    block.type === "task" &&
    block.occurrence.id !== null &&
    block.occurrence.state === "upcoming" &&
    Date.parse(block.occurrence.startsAt) > nowMs
  );
}

/** Whole seconds left in a block; never negative (the clock is a parameter). */
export function secondsLeft(block: DayBlock, nowMs: number): number {
  return Math.max(0, Math.ceil((Date.parse(block.occurrence.endsAt) - nowMs) / 1000));
}

/** The block the card follows by default: the running one, else the next, else the first. */
export function defaultBlock(blocks: DayBlock[]): DayBlock | null {
  return (
    blocks.find((b) => b.occurrence.state === "in_progress") ??
    blocks.find((b) => b.occurrence.state === "upcoming") ??
    blocks[0] ??
    null
  );
}

/** Facts for the companion remark of this screen; null when the screen cannot state them. */
export function remarkFacts(
  blocks: DayBlock[],
  tasksToday: number | null,
): { tasksToday: number; nextBlock: string } | null {
  if (tasksToday === null) return null;
  const sorted = blocks.slice().sort((a, b) => a.start.localeCompare(b.start));
  const running = sorted.findIndex((b) => b.occurrence.state === "in_progress");
  const next =
    running >= 0 ? sorted[running + 1] : sorted.find((b) => b.occurrence.state === "upcoming");
  return next ? { tasksToday, nextBlock: next.name } : null;
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

export interface ScheduleSettings {
  timeZone: string;
  weekStartDay: Weekday;
  supervision: string;
}

/** Reads the three settings the screen needs; each falls back to its registry default. */
export async function loadScheduleSettings(doFetch: FetchLike = fetch): Promise<ScheduleSettings> {
  const fallback: ScheduleSettings = {
    timeZone: SETTINGS["calendar.time_zone"].default,
    weekStartDay: SETTINGS["calendar.week_start_day"].default,
    supervision: SETTINGS["monitor.supervision_level"].default,
  };
  try {
    const res = await doFetch("/api/settings", { cache: "no-store" });
    if (!res.ok) return fallback;
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return fallback;
    const values = parsed.data.data.values;
    const zone = values["calendar.time_zone"];
    const start = values["calendar.week_start_day"];
    const level = values["monitor.supervision_level"];
    return {
      timeZone: typeof zone === "string" ? safeZone(zone) : fallback.timeZone,
      weekStartDay: WEEKDAYS.find((d) => d === start) ?? fallback.weekStartDay,
      supervision: typeof level === "string" ? level : fallback.supervision,
    };
  } catch {
    return fallback;
  }
}

async function read<T>(
  doFetch: FetchLike,
  url: string,
  parse: (body: unknown) => T | null,
): Promise<Loadable<T>> {
  try {
    const res = await doFetch(url, { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const data = parse(await res.json());
    return data === null ? { status: "error" } : { status: "ready", data };
  } catch {
    return { status: "error" };
  }
}

/** The blocks of one day. */
export function loadDay(date: string, doFetch: FetchLike = fetch): Promise<Loadable<DayData>> {
  return read(doFetch, `/api/timetable-rows/day/${encodeURIComponent(date)}`, (body) => {
    const parsed = DayTimetableResponseSchema.safeParse(body);
    return parsed.success && parsed.data.ok ? parsed.data.data : null;
  });
}

/** Outcome and blocks of a range of days (the 42 days of the month grid). */
export function loadDays(
  range: { from: string; to: string },
  doFetch: FetchLike = fetch,
): Promise<Loadable<DaysData>> {
  const query = `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
  return read(doFetch, `/api/timetable-rows/days?${query}`, (body) => {
    const parsed = DaysResponseSchema.safeParse(body);
    return parsed.success && parsed.data.ok ? parsed.data.data : null;
  });
}

export interface ProviderChip {
  connected: boolean;
  lastSyncedAt: string | null;
}
export interface SyncChips {
  google: ProviderChip;
  apple: ProviderChip;
}

/** Google time from the sync status, connection of both providers from the calendar status. */
export async function loadSyncChips(doFetch: FetchLike = fetch): Promise<Loadable<SyncChips>> {
  const [calendar, status] = await Promise.all([
    read(doFetch, "/api/sync/calendar/status", (body) => {
      const parsed = CalendarStatusResponseSchema.safeParse(body);
      return parsed.success && parsed.data.ok ? parsed.data.data : null;
    }),
    read(doFetch, "/api/sync/status", (body) => {
      const parsed = SyncStatusResponseSchema.safeParse(body);
      return parsed.success && parsed.data.ok ? parsed.data.data.links : null;
    }),
  ]);
  if (calendar.status !== "ready") return { status: "error" };
  const link =
    status.status === "ready" ? status.data.find((l) => l.target === "calendar") : undefined;
  const { google, apple } = calendar.data;
  return {
    status: "ready",
    data: {
      google: {
        connected: google.connected,
        lastSyncedAt: link?.lastSyncedAt ?? google.lastSyncedAt,
      },
      apple: { connected: apple.connected, lastSyncedAt: apple.lastSyncedAt },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Actions on a block (the schedule service decides; the web only shows the result)
// ---------------------------------------------------------------------------------------------

export type ActionResult =
  { ok: true } | { ok: false; errorKey: string; params: Record<string, string | number> };

const KNOWN_REFUSALS: readonly string[] = [...FINISH_EARLY_ERROR_CODES, ...LEAVE_ERROR_CODES];
const failed = (
  errorKey = "schedule.error.action",
  params: Record<string, string | number> = {},
): ActionResult => ({ ok: false, errorKey, params });

async function refusal(res: Response): Promise<ActionResult> {
  try {
    const body = (await res.json()) as {
      error?: { code?: string; details?: { limit?: unknown } };
    };
    const code = body.error?.code;
    if (code && KNOWN_REFUSALS.includes(code)) {
      const limit = body.error?.details?.limit;
      return failed(
        `schedule.error.${code.replace("schedule.", "")}`,
        typeof limit === "number" ? { limit } : {},
      );
    }
  } catch {
    // fall through to the generic message
  }
  return failed();
}

/** `POST /api/tasks/:id/finish-early` with the occurrence id. */
export async function finishEarly(
  occurrenceId: string,
  doFetch: FetchLike = fetch,
): Promise<ActionResult> {
  try {
    const res = await doFetch(`/api/tasks/${encodeURIComponent(occurrenceId)}/finish-early`, {
      method: "POST",
    });
    return res.ok ? { ok: true } : await refusal(res);
  } catch {
    return failed();
  }
}

/** `POST /api/tasks/:id/leave`; an empty reason is never sent. */
export async function requestLeave(
  occurrenceId: string,
  reason: string,
  doFetch: FetchLike = fetch,
): Promise<ActionResult> {
  const text = reason.trim();
  if (text === "") return failed();
  try {
    const res = await doFetch(`/api/tasks/${encodeURIComponent(occurrenceId)}/leave`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: text }),
    });
    return res.ok ? { ok: true } : await refusal(res);
  } catch {
    return failed();
  }
}

/**
 * Runs an action of the running card. The acted block is selected first: its new state moves the
 * default selection to another block, and the result must stay on the card the user used.
 */
export async function performAction<R extends { blockId: string }>(
  run: () => Promise<ActionResult>,
  record: R,
  ui: {
    select: (blockId: string) => void;
    close: (record: R) => void;
    fail: (error: Text) => void;
    refresh: () => Promise<unknown>;
  },
): Promise<void> {
  ui.select(record.blockId);
  const res = await run();
  if (!res.ok) {
    ui.fail({ key: res.errorKey, params: res.params });
    return;
  }
  ui.close(record);
  await ui.refresh();
}
