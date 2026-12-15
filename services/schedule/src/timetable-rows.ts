import { randomUUID } from "node:crypto";
import { TimeOfDaySchema, WeekdaySchema, type Weekday } from "@my-wife/contracts";

/** One block of the timetable sheet (docs/spec/20-schedule.md section 1a). */
export interface TimetableRow {
  id: string;
  start: string;
  end: string;
  name: string;
  type: "task" | "routine_block";
  monitored: boolean;
  repeatDays: Weekday[];
  /** Rows are locked by default; the user opens one to edit it. */
  locked: boolean;
}

export type RowField = "start" | "end" | "name" | "type" | "repeatDays";
export type RowProblem =
  | { code: "required" | "end_before_start"; field: RowField }
  | { code: "overlap"; field: "start"; day: Weekday; otherRowId: string };

export type RowInput = Omit<TimetableRow, "id" | "locked">;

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
  const days = Array.isArray(b.repeatDays) ? b.repeatDays : [];
  const repeatDays = WEEKDAY_ORDER.filter((d) => days.includes(d));
  if (!start) problems.push({ code: "required", field: "start" });
  if (!end) problems.push({ code: "required", field: "end" });
  if (start && end && minutes(end) <= minutes(start))
    problems.push({ code: "end_before_start", field: "end" });
  if (!name) problems.push({ code: "required", field: "name" });
  if (!type) problems.push({ code: "required", field: "type" });
  // At least one weekday, and every entry must be a weekday: a block on no day is not a block.
  if (
    !Array.isArray(b.repeatDays) ||
    days.length === 0 ||
    days.some((d) => !WeekdaySchema.safeParse(d).success)
  )
    problems.push({ code: "required", field: "repeatDays" });
  return {
    input: { start, end, name, type: type ?? "task", monitored: b.monitored === true, repeatDays },
    problems,
  };
}

/** Overlap errors against the other saved rows: same weekday and intersecting times. */
export function findOverlaps(input: RowInput, others: TimetableRow[]): RowProblem[] {
  const problems: RowProblem[] = [];
  for (const day of input.repeatDays) {
    const clash = others.find(
      (o) =>
        o.repeatDays.includes(day) &&
        minutes(input.start) < minutes(o.end) &&
        minutes(o.start) < minutes(input.end),
    );
    if (clash) problems.push({ code: "overlap", field: "start", day, otherRowId: clash.id });
  }
  return problems;
}

export type SaveResult =
  | { status: "saved"; row: TimetableRow }
  | { status: "invalid"; problems: RowProblem[] }
  | { status: "locked" }
  | { status: "not_found" };

export interface TimetableRows {
  list(userId: string): TimetableRow[];
  create(userId: string, body: unknown): SaveResult;
  open(userId: string, id: string): TimetableRow | undefined;
  save(userId: string, id: string, body: unknown): SaveResult;
  /** Blocks that appear on the weekday of `date`, ordered by start. */
  on(userId: string, date: string): TimetableRow[];
}

export function createTimetableRows(): TimetableRows {
  const byUser = new Map<string, TimetableRow[]>();
  const rowsOf = (u: string) => byUser.get(u) ?? [];
  const validate = (userId: string, body: unknown, selfId?: string) => {
    const { input, problems } = readRowInput(body);
    if (problems.length > 0) return { input, problems };
    const others = rowsOf(userId).filter((r) => r.id !== selfId);
    return { input, problems: findOverlaps(input, others) };
  };
  return {
    list: (u) => [...rowsOf(u)],
    create(userId, body) {
      const { input, problems } = validate(userId, body);
      if (problems.length > 0) return { status: "invalid", problems };
      const row: TimetableRow = { id: randomUUID(), ...input, locked: true };
      byUser.set(userId, [...rowsOf(userId), row]);
      return { status: "saved", row };
    },
    open(userId, id) {
      const row = rowsOf(userId).find((r) => r.id === id);
      if (row) row.locked = false;
      return row;
    },
    save(userId, id, body) {
      const row = rowsOf(userId).find((r) => r.id === id);
      if (!row) return { status: "not_found" };
      if (row.locked) return { status: "locked" };
      const { input, problems } = validate(userId, body, id);
      if (problems.length > 0) return { status: "invalid", problems };
      Object.assign(row, input, { locked: true });
      return { status: "saved", row };
    },
    on(userId, date) {
      const day = WEEKDAY_ORDER[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
      return rowsOf(userId)
        .filter((r) => r.repeatDays.includes(day))
        .sort((a, b) => minutes(a.start) - minutes(b.start));
    },
  };
}
