import { SETTINGS, TimeOfDaySchema, WeekdaySchema, type SettingKey } from "@my-wife/contracts";
import { dayProfileOf, wakeTimeOf } from "./routine-blocks";
import { buildStarterRoutines } from "./routines";
import type { RowInput } from "./timetable-rows";

/**
 * Block lengths of the standard day template that no setting holds. They are starting values of
 * editable timetable rows, and a caller may pass others.
 */
export interface DayTemplateMinutes {
  topThree: number;
  exerciseDinner: number;
  sleep: number;
}

export const DEFAULT_TEMPLATE_MINUTES: DayTemplateMinutes = {
  topThree: 15,
  exerciseDinner: 120,
  sleep: 15,
};

export type TemplateNameKey =
  | "wake"
  | "morning"
  | "top_three"
  | "deep_work"
  | "lunch"
  | "work"
  | "exercise_dinner"
  | "study"
  | "reflection"
  | "sleep";

export type TemplateRow = Omit<RowInput, "name" | "displayType"> &
  Required<Pick<RowInput, "displayType">> & { nameKey: TemplateNameKey };

/** A half-open span of minutes from local midnight. */
type Span = readonly [number, number];

const DAY_MINUTES = 24 * 60;
/** A row cannot end at 24:00, so the last minute of the day closes it. */
const LAST_MINUTE = DAY_MINUTES - 1;

const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const toTime = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** A span that ends before it starts passes midnight and is read as two spans of the day. */
const spansOf = (start: number, end: number): Span[] =>
  end >= start
    ? [[start, end]]
    : [
        [start, LAST_MINUTE],
        [0, end],
      ];

/** The parts of `span` that no placed span covers. */
function freeParts(span: Span, placed: Span[]): Span[] {
  let parts: Span[] = [[span[0], Math.min(span[1], LAST_MINUTE)]];
  for (const [from, to] of placed)
    parts = parts.flatMap(([a, b]): Span[] => [
      [a, Math.min(b, from)],
      [Math.max(a, to), b],
    ]);
  return parts.filter(([a, b]) => b > a);
}

/**
 * Pure: the standard day template (docs/spec/40-identity-onboarding.md section 7) from the
 * setup answers and other user settings, with registry defaults for what is unset. Blocks are
 * placed in order of priority, and a later block only gets the time still free.
 */
export function buildDayTemplate(
  raw: Record<string, unknown>,
  today: string,
  minutes: DayTemplateMinutes = DEFAULT_TEMPLATE_MINUTES,
): TemplateRow[] {
  const time = (key: SettingKey) => {
    const parsed = TimeOfDaySchema.safeParse(raw[key]);
    return toMinutes(parsed.success ? parsed.data : (SETTINGS[key].default as string));
  };
  const count = (key: SettingKey) => {
    const v = raw[key];
    return typeof v === "number" && Number.isInteger(v) && v > 0
      ? v
      : (SETTINGS[key].default as number);
  };
  /**
   * A start and end pair. It passes midnight only when the user gave both sides; otherwise a pair
   * that ends before it starts is one answer against one default, and both defaults are used.
   * Settings arrive with defaults filled in, so "given" means different from the default.
   */
  const pair = (startKey: SettingKey, endKey: SettingKey): [number, number] => {
    const [start, end] = [time(startKey), time(endKey)];
    const fallback = (key: SettingKey) => toMinutes(SETTINGS[key].default as string);
    const bothGiven = start !== fallback(startKey) && end !== fallback(endKey);
    return end > start || bothGiven ? [start, end] : [fallback(startKey), fallback(endKey)];
  };
  const meals = buildStarterRoutines(raw);
  const windowOf = (id: string) => meals.find((r) => r.id === id)!.window!;

  const workDays = WeekdaySchema.options.filter((_, i) => {
    // 2024-01-01 was a Monday, so the offset walks the weekdays in order.
    const day = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    return dayProfileOf(raw, day) === "weekday";
  });
  const placed: Span[] = [];
  const rows: TemplateRow[] = [];
  const place = (
    nameKey: TemplateNameKey,
    type: TemplateRow["type"],
    displayType: TemplateRow["displayType"],
    spans: Span[],
    monitored = false,
  ) => {
    // A monitored block too short for one work session would only invite faults.
    const shortest = monitored ? count("schedule.pomodoro_work_minutes") : 1;
    for (const span of spans)
      for (const [from, to] of freeParts(span, placed)) {
        if (to - from < shortest) continue;
        placed.push([from, to]);
        rows.push({
          nameKey,
          type,
          displayType,
          monitored,
          start: toTime(from),
          end: toTime(to),
          repeatDays: monitored ? [...workDays] : [...WeekdaySchema.options],
        });
      }
  };

  const wake = toMinutes(wakeTimeOf(raw, today));
  const photoEnd = wake + count("routine.wake_photo_window_minutes");
  const sleep = time("routine.sleep.start");
  const pick = time("schedule.morning_pick_time");
  const reflection = time("schedule.evening_reflection_time");
  const [workStart, workEnd] = pair("schedule.work_start", "schedule.work_end");
  const [focusStart, focusEnd] = pair("schedule.best_focus_start", "schedule.best_focus_end");
  const lunch = windowOf("lunch");
  const lunchFrom = toMinutes(lunch.from);
  const lunchTo = toMinutes(lunch.to);
  const lunchStart = focusEnd >= lunchFrom && focusEnd < lunchTo ? focusEnd : lunchFrom;
  // After a night shift the evening block keeps the dinner time.
  const dinnerStart = workEnd > workStart ? workEnd : toMinutes(windowOf("dinner").from);
  const dinnerEnd = dinnerStart + minutes.exerciseDinner;
  // The checklist closes when the wind-down before sleep starts.
  const windDown =
    (sleep > wake ? sleep : sleep + DAY_MINUTES) - count("routine.winddown_lead_minutes");

  place("wake", "routine_block", "routine", [[wake, photoEnd]]);
  place("sleep", "routine_block", "routine", [[sleep, sleep + minutes.sleep]]);
  place("deep_work", "task", "work", spansOf(focusStart, focusEnd), true);
  place("lunch", "routine_block", "rest", [[lunchStart, lunchTo]]);
  // Daily rhythm blocks are `task` rows: a routine block here would be taken for a meal.
  place("top_three", "task", "work", [[pick, pick + minutes.topThree]]);
  place("reflection", "task", "work", [
    [reflection, Math.max(windDown, reflection + minutes.topThree)],
  ]);
  place("work", "task", "work", spansOf(workStart, workEnd), true);
  place("morning", "routine_block", "routine", [[photoEnd, pick]]);
  place("exercise_dinner", "routine_block", "rest", [[dinnerStart, dinnerEnd]]);
  place("study", "task", "study", [[dinnerEnd, reflection]]);

  return rows.sort((a, b) => a.start.localeCompare(b.start));
}
