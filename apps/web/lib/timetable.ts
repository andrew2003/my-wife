import {
  DaysOffResponseSchema,
  DaysResponseSchema,
  DeleteTimetableRowResponseSchema,
  LastSheetExportResponseSchema,
  RowInvalidErrorSchema,
  SaveTimetableRowResponseSchema,
  SheetExportResponseSchema,
  SyncStatusResponseSchema,
  TimetableRowResponseSchema,
  TimetableRowsResponseSchema,
  type SaveTimetableRowRequestSchema,
  type SheetExport,
  type TimetableDisplayTypeSchema,
  type TimetableRowProblemSchema,
  type TimetableRowSchema,
  type Weekday,
} from "@my-wife/contracts";
import type { z } from "zod";
import { WEEKDAYS, type Loadable } from "./schedule-screen";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type TimetableRow = z.infer<typeof TimetableRowSchema>;
export type RowProblem = z.infer<typeof TimetableRowProblemSchema>;
export type DisplayType = z.infer<typeof TimetableDisplayTypeSchema>;
export type SaveRowBody = z.infer<typeof SaveTimetableRowRequestSchema>;
/** What the user can change on one row. */
export type BlockForm = Pick<
  TimetableRow,
  "start" | "end" | "name" | "monitored" | "repeatDays"
> & {
  displayType: DisplayType;
};
export type RowField = "start" | "end" | "name" | "repeatDays";

export const DISPLAY_TYPES: readonly DisplayType[] = ["work", "study", "routine", "rest"];

export const SHEET_TABS = ["blocks", "week"] as const;
export type SheetTab = (typeof SHEET_TABS)[number];
export const parseSheetTab = (raw: string | undefined): SheetTab =>
  SHEET_TABS.find((t) => t === raw) ?? "blocks";

/** The open row "Add block" creates, as drawn: empty, Work, not monitored, Monday to Friday. */
export const newDraft = (): BlockForm => ({
  start: "",
  end: "",
  name: "",
  displayType: "work",
  monitored: false,
  repeatDays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
});

export const formOf = (row: TimetableRow): BlockForm => ({
  start: row.start,
  end: row.end,
  name: row.name,
  displayType: row.displayType,
  monitored: row.monitored,
  repeatDays: [...row.repeatDays],
});

/** Routine and rest are routine blocks, so a rest block never raises late-task items (Q-AJ). */
const typeOf = (display: DisplayType): TimetableRow["type"] =>
  display === "routine" || display === "rest" ? "routine_block" : "task";

/** The save body; on an edit the stored type stays unless the choice crosses the two kinds. */
export function saveBody(form: BlockForm, stored?: TimetableRow): SaveRowBody {
  const chosen = typeOf(form.displayType);
  const type = stored && typeOf(stored.displayType) === chosen ? stored.type : chosen;
  return { ...form, type };
}

export const byStart = <T extends { start: string }>(rows: readonly T[]): T[] =>
  [...rows].sort((a, b) => a.start.localeCompare(b.start));

export const orderedDays = (days: readonly Weekday[], startDay: Weekday): Weekday[] => {
  const first = WEEKDAYS.indexOf(startDay);
  const rank = (d: Weekday) => (WEEKDAYS.indexOf(d) - first + 7) % 7;
  return [...days].sort((a, b) => rank(a) - rank(b));
};

const minutesOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

export function summaryOf(rows: readonly TimetableRow[]) {
  const monitored = rows.filter((r) => r.monitored);
  const total = monitored.reduce(
    (sum, r) => sum + (minutesOf(r.end) - minutesOf(r.start)) * r.repeatDays.length,
    0,
  );
  return {
    blocks: rows.length,
    monitored: monitored.length,
    hours: Math.floor(total / 60),
    minutes: total % 60,
  };
}

/** One line of the problems box, pointing at the field to fix. */
export interface ProblemLine {
  rowKey: string;
  field: RowField;
  key: string;
  /** Typed name of the row; empty when it has none yet. */
  name?: string;
  other?: string;
  days?: Weekday[];
}

export interface RefusedSave {
  rowKey: string;
  name: string;
  problems: RowProblem[];
}

/** The lines of the refused saves that are still open; overlaps with one row make one line. */
export function problemLines(
  refused: readonly RefusedSave[],
  rows: readonly TimetableRow[],
  startDay: Weekday = "monday",
): ProblemLine[] {
  const lines: ProblemLine[] = [];
  for (const { rowKey, name, problems } of refused) {
    const overlaps = new Map<string, ProblemLine>();
    const own: ProblemLine[] = [];
    const add = (field: RowField, key: string) => {
      const full = `timetable.problem.${key}`;
      if (!own.some((l) => l.key === full)) own.push({ rowKey, field, key: full, name });
    };
    for (const p of problems) {
      if (p.code === "overlap") {
        let line = overlaps.get(p.otherRowId);
        if (!line) {
          const other = rows.find((r) => r.id === p.otherRowId)?.name ?? "";
          const key = "timetable.problem.overlap";
          line = { rowKey, field: "start", key, name, other, days: [] };
          overlaps.set(p.otherRowId, line);
          own.push(line);
        }
        line.days = orderedDays([...(line.days ?? []), p.day], startDay);
      } else if (p.code === "end_before_start") {
        add("end", "end_before_start");
      } else if (p.field === "start" || p.field === "end") {
        add(p.field, "missing_time");
      } else if (p.field === "name") {
        own.push({ rowKey, field: "name", key: "timetable.problem.no_name" });
      } else if (p.field === "repeatDays") {
        add("repeatDays", "no_days");
      }
    }
    lines.push(...own);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

const ROWS = "/api/timetable-rows";
const rowUrl = (id: string) => `${ROWS}/${encodeURIComponent(id)}`;
const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** The parsed body of a successful answer, or null. */
async function call<S extends z.ZodType<{ ok: boolean; data?: unknown }>>(
  doFetch: FetchLike,
  schema: S,
  url: string,
  init: RequestInit = { cache: "no-store" },
): Promise<Extract<z.infer<S>, { ok: true }> | null> {
  try {
    const res = await doFetch(url, init);
    if (!res.ok) return null;
    const parsed = schema.safeParse(await res.json());
    return parsed.success && parsed.data.ok
      ? (parsed.data as Extract<z.infer<S>, { ok: true }>)
      : null;
  } catch {
    return null;
  }
}

export async function loadRows(doFetch: FetchLike = fetch): Promise<Loadable<TimetableRow[]>> {
  const body = await call(doFetch, TimetableRowsResponseSchema, ROWS);
  return body ? { status: "ready", data: byStart(body.data.rows) } : { status: "error" };
}

/** The days marked off within a range. */
export async function loadDayOffs(
  from: string,
  to: string,
  doFetch: FetchLike = fetch,
): Promise<Loadable<string[]>> {
  const url = `${ROWS}/days?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  const body = await call(doFetch, DaysResponseSchema, url);
  return body
    ? { status: "ready", data: body.data.days.filter((d) => d.dayOff).map((d) => d.date) }
    : { status: "error" };
}

/** `unknown` when the status cannot be read: the export route then decides. */
export type SheetsLink = "ready" | "not_linked" | "unknown";

export async function loadSheetsLink(doFetch: FetchLike = fetch): Promise<SheetsLink> {
  const body = await call(doFetch, SyncStatusResponseSchema, "/api/sync/status");
  if (!body) return "unknown";
  const link = body.data.links.find((l) => l.target === "sheets");
  return link?.state === "ready" ? "ready" : "not_linked";
}

export async function loadLastExport(doFetch: FetchLike = fetch): Promise<SheetExport | null> {
  const url = "/api/sync/export?kind=timetable";
  const body = await call(doFetch, LastSheetExportResponseSchema, url);
  return body?.data.export ?? null;
}

export type ExportResult =
  { ok: true; export: SheetExport } | { ok: false; reason: "not_linked" | "failed" };

export async function exportSheet(doFetch: FetchLike = fetch): Promise<ExportResult> {
  try {
    const res = await doFetch("/api/sync/export", jsonInit("POST", { kind: "timetable" }));
    if (res.status === 409) return { ok: false, reason: "not_linked" };
    if (res.ok) {
      const parsed = SheetExportResponseSchema.safeParse(await res.json());
      if (parsed.success && parsed.data.ok) return { ok: true, export: parsed.data.data.export };
    }
  } catch {
    // reported below
  }
  return { ok: false, reason: "failed" };
}

export async function openRow(
  id: string,
  doFetch: FetchLike = fetch,
): Promise<TimetableRow | null> {
  const url = `${rowUrl(id)}/open`;
  const body = await call(doFetch, TimetableRowResponseSchema, url, { method: "POST" });
  return body?.data.row ?? null;
}

export async function cancelPending(
  id: string,
  doFetch: FetchLike = fetch,
): Promise<TimetableRow | null> {
  const url = `${rowUrl(id)}/cancel-pending`;
  const body = await call(doFetch, TimetableRowResponseSchema, url, { method: "POST" });
  return body?.data.row ?? null;
}

export type SaveRowResult =
  | { status: "saved"; row: TimetableRow }
  | { status: "invalid"; problems: RowProblem[] }
  | { status: "failed" };

/** Saves and locks a row; `id` null creates it. */
export async function saveRow(
  id: string | null,
  body: SaveRowBody,
  doFetch: FetchLike = fetch,
): Promise<SaveRowResult> {
  try {
    const res = await doFetch(
      id === null ? ROWS : rowUrl(id),
      jsonInit(id === null ? "POST" : "PUT", body),
    );
    const parsed = SaveTimetableRowResponseSchema.safeParse(await res.json());
    if (!parsed.success) return { status: "failed" };
    if (parsed.data.ok) return { status: "saved", row: parsed.data.data.row };
    const invalid = RowInvalidErrorSchema.safeParse(parsed.data.error);
    return res.status === 422 && invalid.success
      ? { status: "invalid", problems: invalid.data.details }
      : { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}

/** `row` is null when it is gone at once, else it carries the pending removal. */
export async function deleteRow(
  id: string,
  doFetch: FetchLike = fetch,
): Promise<{ ok: true; row: TimetableRow | null } | { ok: false }> {
  const init = { method: "DELETE" };
  const body = await call(doFetch, DeleteTimetableRowResponseSchema, rowUrl(id), init);
  return body ? { ok: true, row: body.data.row } : { ok: false };
}

/** Marks or unmarks one day; the answer is every marked day, or null when refused. */
export async function setDayOff(
  date: string,
  off: boolean,
  doFetch: FetchLike = fetch,
): Promise<string[] | null> {
  const url = off ? "/api/days-off" : `/api/days-off/${encodeURIComponent(date)}`;
  const init = off ? jsonInit("POST", { date }) : { method: "DELETE" };
  const body = await call(doFetch, DaysOffResponseSchema, url, init);
  return body?.data.dates ?? null;
}
