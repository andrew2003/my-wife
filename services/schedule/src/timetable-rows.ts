import { randomUUID } from "node:crypto";
import {
  TimeOfDaySchema,
  TimetableDisplayTypeSchema,
  WeekdaySchema,
  type Weekday,
} from "@my-wife/contracts";

/** One block of the timetable sheet (docs/spec/20-schedule.md section 1a). */
export type DisplayType = (typeof TimetableDisplayTypeSchema.options)[number];

export interface TimetableRow {
  id: string;
  start: string;
  end: string;
  name: string;
  type: "task" | "routine_block";
  /** Looks only; faults and check-ins read `type`. */
  displayType: DisplayType;
  monitored: boolean;
  repeatDays: Weekday[];
  /** Rows are locked by default; the user opens one to edit it. */
  locked: boolean;
  /** A lowering or removal of a monitored block, applied from the next week start (spec 20 1a). */
  pendingChange: PendingChange | null;
}

/** The monitoring fields a pending lowering will set once it takes effect. */
export interface PendingChange {
  start: string;
  end: string;
  monitored: boolean;
  repeatDays: Weekday[];
  /** UTC instant of the next week start, for display. */
  effectiveFrom: string;
  /** Local date of the next week start; the change applies on this day and after. */
  effectiveDate: string;
  /** Set when the change removes the row. */
  removal?: true;
}

/** Where a pending lowering lands and which local day it is now. */
export interface RowContext {
  /** The user's local date now. */
  today: string;
  effectiveFrom: string;
  effectiveDate: string;
}

export type RowField = "start" | "end" | "name" | "type" | "displayType" | "repeatDays";
export type RowProblem =
  | { code: "required" | "end_before_start"; field: RowField }
  | { code: "overlap"; field: "start"; day: Weekday; otherRowId: string };

export type RowInput = Omit<TimetableRow, "id" | "locked" | "pendingChange" | "displayType"> & {
  /** Absent when the request does not name one. */
  displayType?: DisplayType;
};

/** The display type of a row that was saved without one. */
export const displayTypeFor = (type: TimetableRow["type"]): DisplayType =>
  type === "task" ? "work" : "routine";

const WEEKDAY_ORDER = WeekdaySchema.options;
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** Reads a request body into a row input plus completeness problems. Pure. */
export function readRowInput(body: unknown): { input: RowInput; problems: RowProblem[] } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const problems: RowProblem[] = [];
  const time = (v: unknown) => (TimeOfDaySchema.safeParse(v).success ? (v as string) : "");
  const start = time(b.start);
  const end = time(b.end);
  const name = typeof b.name === "string" ? b.name.trim() : "";
  const type = b.type === "task" || b.type === "routine_block" ? b.type : undefined;
  const display = TimetableDisplayTypeSchema.optional().safeParse(b.displayType);
  const days = Array.isArray(b.repeatDays) ? b.repeatDays : [];
  const repeatDays = WEEKDAY_ORDER.filter((d) => days.includes(d));
  if (!start) problems.push({ code: "required", field: "start" });
  if (!end) problems.push({ code: "required", field: "end" });
  if (start && end && minutes(end) <= minutes(start))
    problems.push({ code: "end_before_start", field: "end" });
  if (!name) problems.push({ code: "required", field: "name" });
  if (!type) problems.push({ code: "required", field: "type" });
  if (!display.success) problems.push({ code: "required", field: "displayType" });
  // At least one weekday, and every entry must be a weekday: a block on no day is not a block.
  if (
    !Array.isArray(b.repeatDays) ||
    days.length === 0 ||
    days.some((d) => !WeekdaySchema.safeParse(d).success)
  )
    problems.push({ code: "required", field: "repeatDays" });
  return {
    input: {
      start,
      end,
      name,
      type: type ?? "task",
      ...(display.data && { displayType: display.data }),
      monitored: b.monitored === true,
      repeatDays,
    },
    problems,
  };
}

const intersects = (a: { start: string; end: string }, b: { start: string; end: string }) =>
  minutes(a.start) < minutes(b.end) && minutes(b.start) < minutes(a.end);

/** Overlap errors against the other saved rows: same weekday and intersecting times. */
export function findOverlaps(input: RowInput, others: TimetableRow[]): RowProblem[] {
  const problems: RowProblem[] = [];
  for (const day of input.repeatDays) {
    const clash = others.find((o) => o.repeatDays.includes(day) && intersects(input, o));
    if (clash) problems.push({ code: "overlap", field: "start", day, otherRowId: clash.id });
  }
  return problems;
}

/** Loosening of a monitored block: monitoring off, a shorter span or a removed weekday. */
export function isLowering(current: RowInput, next: RowInput): boolean {
  return (
    current.monitored &&
    (!next.monitored ||
      minutes(next.start) > minutes(current.start) ||
      minutes(next.end) < minutes(current.end) ||
      current.repeatDays.some((d) => !next.repeatDays.includes(d)))
  );
}

type Monitoring = Pick<RowInput, "start" | "end" | "monitored" | "repeatDays">;
const monitoringOf = (r: Monitoring): Monitoring => ({
  start: r.start,
  end: r.end,
  monitored: r.monitored,
  repeatDays: r.repeatDays,
});

const sameMonitoring = (a: Monitoring, b: Monitoring) =>
  a.start === b.start &&
  a.end === b.end &&
  a.monitored === b.monitored &&
  a.repeatDays.length === b.repeatDays.length &&
  a.repeatDays.every((d) => b.repeatDays.includes(d));

/** The row as it is on `date`: a pending change counts from its effective date. */
function viewOn(row: TimetableRow, date: string): TimetableRow | null {
  const p = row.pendingChange;
  if (!p || date < p.effectiveDate) return row;
  if (p.removal) return null;
  return { ...row, ...monitoringOf(p), pendingChange: null };
}

export type SaveResult =
  | { status: "saved"; row: TimetableRow }
  | { status: "invalid"; problems: RowProblem[] }
  | { status: "locked" }
  | { status: "not_found" };

export type RemoveResult =
  /** `row` is null when it is gone at once, else it carries the pending removal. */
  { status: "removed"; row: TimetableRow | null } | { status: "locked" } | { status: "not_found" };

/** Everything held for one user, as plain data. */
export interface TimetableState {
  /** In creation order. */
  rows: Array<{ row: TimetableRow; createdOn?: string }>;
  /** Oldest removal first. */
  removed: Array<{ row: TimetableRow; removedFrom: string; createdOn?: string }>;
  daysOff: string[];
}

export interface TimetableRows {
  list(userId: string, ctx: RowContext): TimetableRow[];
  /**
   * Fills the sheet with generated rows, once per user. Does nothing when the user already has
   * or had a row, so that edits and deletions are never overwritten. The rows must be valid.
   */
  seed(userId: string, inputs: RowInput[], today?: string): boolean;
  /** Saves a new row; changes already due are applied first, so a removed slot is free. */
  create(userId: string, body: unknown, ctx: Pick<RowContext, "today">): SaveResult;
  open(userId: string, id: string, ctx: RowContext): TimetableRow | undefined;
  save(userId: string, id: string, body: unknown, ctx: RowContext): SaveResult;
  /** Deletes an open row; a monitored one waits for the next week start. */
  remove(userId: string, id: string, ctx: RowContext): RemoveResult;
  /** Removes a pending change; undefined when the row is unknown or has none. */
  cancelPending(userId: string, id: string, ctx: RowContext): TimetableRow | undefined;
  /**
   * Blocks that appear on the weekday of `date`, ordered by start; none on a day off.
   * A deleted row stays on the days before its removal.
   */
  on(userId: string, date: string): TimetableRow[];
  isDayOff(userId: string, date: string): boolean;
  daysOff(userId: string): string[];
  addDayOff(userId: string, date: string): void;
  removeDayOff(userId: string, date: string): boolean;
}

export function createTimetableRows(): TimetableRows & {
  /** A copy of one user's state, to be stored. */
  snapshot(userId: string): TimetableState;
  /** Replaces one user's state with a stored copy. */
  restore(userId: string, state: TimetableState): void;
} {
  const byUser = new Map<string, TimetableRow[]>();
  const offByUser = new Map<string, Set<string>>();
  const rowsOf = (u: string) => byUser.get(u) ?? [];
  /** Local date each row was created on; a row is not on any earlier day, so none is missed. */
  const createdOn = new Map<string, string>();
  /** Deleted rows, oldest removal first, kept so that past days stay as they were. */
  const removedByUser = new Map<string, Array<{ row: TimetableRow; removedFrom: string }>>();
  /** Takes a row off the sheet; it no longer shows from the local date `removedFrom` on. */
  const drop = (userId: string, row: TimetableRow, removedFrom: string) => {
    removedByUser.set(userId, [
      ...(removedByUser.get(userId) ?? []),
      { row: { ...row, locked: true, pendingChange: null }, removedFrom },
    ]);
    byUser.set(
      userId,
      rowsOf(userId).filter((r) => r.id !== row.id),
    );
  };
  /** Applies every pending change whose week has started. */
  const settle = (userId: string, ctx: Pick<RowContext, "today">) => {
    for (const r of rowsOf(userId)) {
      if (r.pendingChange && r.pendingChange.effectiveDate <= ctx.today) {
        if (r.pendingChange.removal) drop(userId, r, r.pendingChange.effectiveDate);
        else Object.assign(r, monitoringOf(r.pendingChange), { pendingChange: null });
      }
    }
  };
  const validate = (userId: string, body: unknown, selfId?: string) => {
    const { input, problems } = readRowInput(body);
    if (problems.length > 0) return { input, problems };
    const others = rowsOf(userId).filter((r) => r.id !== selfId);
    return { input, problems: findOverlaps(input, others) };
  };
  const newRow = (input: RowInput): TimetableRow => ({
    id: randomUUID(),
    ...input,
    displayType: input.displayType ?? displayTypeFor(input.type),
    locked: true,
    pendingChange: null,
  });
  const withCreatedOn = <T extends { row: TimetableRow }>(entry: T) => {
    const date = createdOn.get(entry.row.id);
    return { ...entry, ...(date !== undefined && { createdOn: date }) };
  };
  return {
    snapshot: (userId) =>
      structuredClone({
        rows: rowsOf(userId).map((row) => withCreatedOn({ row })),
        removed: (removedByUser.get(userId) ?? []).map(withCreatedOn),
        daysOff: [...(offByUser.get(userId) ?? [])].sort(),
      }),
    restore(userId, state) {
      const copy = structuredClone(state);
      for (const e of [...copy.rows, ...copy.removed])
        if (e.createdOn !== undefined) createdOn.set(e.row.id, e.createdOn);
      // A user who had rows keeps a list, so that the template is not seeded again.
      if (copy.rows.length > 0 || copy.removed.length > 0)
        byUser.set(
          userId,
          copy.rows.map((e) => e.row),
        );
      else byUser.delete(userId);
      if (copy.removed.length > 0)
        removedByUser.set(
          userId,
          copy.removed.map(({ row, removedFrom }) => ({ row, removedFrom })),
        );
      else removedByUser.delete(userId);
      offByUser.set(userId, new Set(copy.daysOff));
    },
    seed(userId, inputs, today) {
      // A user who had rows keeps a list, empty or not, or a removed row.
      if (byUser.has(userId) || removedByUser.has(userId)) return false;
      const rows = inputs.map(newRow);
      if (today) for (const r of rows) createdOn.set(r.id, today);
      byUser.set(userId, rows);
      return true;
    },
    list(u, ctx) {
      settle(u, ctx);
      return [...rowsOf(u)];
    },
    create(userId, body, ctx) {
      settle(userId, ctx);
      const { input, problems } = validate(userId, body);
      if (problems.length > 0) return { status: "invalid", problems };
      const row = newRow(input);
      createdOn.set(row.id, ctx.today);
      byUser.set(userId, [...rowsOf(userId), row]);
      return { status: "saved", row };
    },
    open(userId, id, ctx) {
      settle(userId, ctx);
      const row = rowsOf(userId).find((r) => r.id === id);
      if (row) row.locked = false;
      return row;
    },
    save(userId, id, body, ctx) {
      settle(userId, ctx);
      const row = rowsOf(userId).find((r) => r.id === id);
      if (!row) return { status: "not_found" };
      if (row.locked) return { status: "locked" };
      const { input, problems } = validate(userId, body, id);
      if (problems.length > 0) return { status: "invalid", problems };
      // Name and both types never loosen monitoring, so they apply at once either way.
      row.name = input.name;
      row.displayType =
        input.displayType ??
        (input.type === row.type ? row.displayType : displayTypeFor(input.type));
      row.type = input.type;
      row.locked = true;
      if (isLowering(row, input)) {
        row.pendingChange = {
          ...monitoringOf(input),
          effectiveFrom: ctx.effectiveFrom,
          effectiveDate: ctx.effectiveDate,
        };
      } else if (row.pendingChange && sameMonitoring(row, input)) {
        // Opened and locked without touching times, monitoring or days: the pending change stays.
      } else {
        Object.assign(row, monitoringOf(input), { pendingChange: null });
      }
      return { status: "saved", row };
    },
    remove(userId, id, ctx) {
      settle(userId, ctx);
      const row = rowsOf(userId).find((r) => r.id === id);
      if (!row) return { status: "not_found" };
      if (row.locked) return { status: "locked" };
      if (!row.monitored) {
        drop(userId, row, ctx.today);
        return { status: "removed", row: null };
      }
      // Removing monitoring is a loosening, so it waits like any other (spec 20 section 1a).
      row.locked = true;
      row.pendingChange = {
        ...monitoringOf(row),
        monitored: false,
        effectiveFrom: ctx.effectiveFrom,
        effectiveDate: ctx.effectiveDate,
        removal: true,
      };
      return { status: "removed", row };
    },
    cancelPending(userId, id, ctx) {
      settle(userId, ctx);
      const row = rowsOf(userId).find((r) => r.id === id);
      if (!row?.pendingChange) return undefined;
      row.pendingChange = null;
      return row;
    },
    on(userId, date) {
      if (offByUser.get(userId)?.has(date)) return [];
      const day = WEEKDAY_ORDER[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
      const onDay = (r: TimetableRow | null): r is TimetableRow =>
        r !== null && r.repeatDays.includes(day);
      // A slot freed by a delete may be filled again; on the days before, the deleted row wins.
      const removed: TimetableRow[] = [];
      for (const { row, removedFrom } of removedByUser.get(userId) ?? [])
        if (
          date < removedFrom &&
          (createdOn.get(row.id) ?? "") <= date &&
          onDay(row) &&
          !removed.some((o) => intersects(o, row))
        )
          removed.push(row);
      const live = rowsOf(userId)
        .filter((r) => (createdOn.get(r.id) ?? "") <= date)
        .map((r) => viewOn(r, date))
        .filter(onDay)
        .filter((r) => !removed.some((o) => intersects(o, r)));
      return [...removed, ...live].sort((a, b) => minutes(a.start) - minutes(b.start));
    },
    isDayOff: (u, date) => offByUser.get(u)?.has(date) ?? false,
    daysOff: (u) => [...(offByUser.get(u) ?? [])].sort(),
    addDayOff(u, date) {
      offByUser.set(u, (offByUser.get(u) ?? new Set()).add(date));
    },
    removeDayOff: (u, date) => offByUser.get(u)?.delete(date) ?? false,
  };
}
