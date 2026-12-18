import type { SettingKey, Weekday } from "@my-wife/contracts";
import { SETTINGS } from "@my-wife/contracts";
import type { PlanStore, PlanTask, TaskState } from "./plan";
import { zonedInstant, zoneSetting, type LedgerStore } from "./review";
import type { RoutineStore } from "./routines";
import type { SessionStore, WorkSession } from "./sessions";
import type { TimetableRows } from "./timetable-rows";
import type { WakeStore } from "./wake";

export interface DemoWeekDeps {
  store: PlanStore;
  userId: string;
  /** First day of the week, `YYYY-MM-DD`. Time is a parameter so the seed can be simulated. */
  firstDay: string;
  newId: () => string;
}

/**
 * Gives the demo user a current week so the planning, routines and review screens have a
 * week to read. Idempotent: a user that already has a week is left as it is. The week is
 * still open: its review shows the week so far.
 */
export function seedDemoWeek(deps: DemoWeekDeps): "seeded" | "exists" {
  const { store, userId } = deps;
  if (store.latestWeek(userId)) return "exists";
  store.addWeek({
    id: deps.newId(),
    userId,
    firstDay: deps.firstDay,
    state: "active",
    closedAnnounced: false,
    reviewAnnounced: false,
  });
  return "seeded";
}

/** User settings the schedule sample data relies on (the demo state writes them to identity). */
export const DEMO_SCHEDULE_SETTINGS = {
  "routine.wake.time": "06:30",
  "routine.wake.level": "track",
  "routine.meals.level": "remind",
  "routine.bedtime_lead_minutes": 30,
} as const satisfies Partial<Record<SettingKey, unknown>>;

/** Storage ports the schedule sample data is written to; the same ones the service reads. */
export interface ScheduleDemoStores {
  sessions: SessionStore;
  wake: WakeStore;
  routines: RoutineStore;
  ledger: LedgerStore;
  timetableRows: TimetableRows;
}

export interface DemoScheduleDeps {
  store: PlanStore;
  stores: ScheduleDemoStores;
  userId: string;
  /** First day (Monday) of the open week, `YYYY-MM-DD`. */
  firstDay: string;
  /** The simulated clock; days before today read as history, later days as plan. */
  now: () => Date;
  locale: "vi" | "en";
  /** Id of the open week; the closed weeks before it derive theirs from it. */
  weekId: string;
  /**
   * Seed a running session on today's deep work block. Off by default: the canvas shows the
   * block current, with no session yet.
   */
  runningSession?: boolean;
}

type RowKey = "wake" | "review" | "deepWork" | "lunch" | "study" | "bed";

/** Demo data, not interface text: block and task names are stored content in the user's language. */
const NAMES: Record<"vi" | "en", { rows: Record<RowKey, string>; fillers: string[] }> = {
  en: {
    rows: {
      wake: "Wake up and take a photo",
      review: "Review the weekly plan",
      deepWork: "Deep work block",
      lunch: "Lunch",
      study: "Study English",
      bed: "Go to bed",
    },
    fillers: ["Plan the day", "Tidy the desk", "Read a chapter", "Take a walk", "Review the notes"],
  },
  vi: {
    rows: {
      wake: "Thức dậy và chụp ảnh",
      review: "Xem lại kế hoạch tuần",
      deepWork: "Khối làm việc sâu",
      lunch: "Ăn trưa",
      study: "Học tiếng Anh",
      bed: "Đi ngủ",
    },
    fillers: ["Lên kế hoạch ngày", "Dọn bàn làm việc", "Đọc một chương", "Đi bộ", "Ôn lại ghi chú"],
  },
};

const ALL_DAYS: Weekday[] = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];
const SIX_DAYS = ALL_DAYS.slice(0, 6);

interface RowSpec {
  key: RowKey;
  start: string;
  end: string;
  type: "task" | "routine_block";
  /** Only where the artboard draws something else than the kind implies. */
  displayType?: "study";
  monitored: boolean;
  repeatDays: Weekday[];
}

const ROWS: RowSpec[] = [
  {
    key: "wake",
    start: "06:30",
    end: "06:45",
    type: "routine_block",
    monitored: false,
    repeatDays: ALL_DAYS,
  },
  {
    key: "review",
    start: "08:30",
    end: "08:50",
    type: "task",
    monitored: false,
    repeatDays: ["monday", "saturday"],
  },
  {
    key: "deepWork",
    start: "09:00",
    end: "10:30",
    type: "task",
    monitored: true,
    repeatDays: SIX_DAYS,
  },
  {
    key: "lunch",
    start: "12:00",
    end: "13:00",
    type: "routine_block",
    monitored: false,
    repeatDays: ALL_DAYS,
  },
  {
    key: "study",
    start: "14:00",
    end: "15:00",
    type: "task",
    displayType: "study",
    monitored: false,
    repeatDays: ["monday", "wednesday", "friday", "saturday"],
  },
  {
    key: "bed",
    start: "23:00",
    end: "23:15",
    type: "routine_block",
    monitored: false,
    repeatDays: ALL_DAYS,
  },
];

/** Tasks a day holds in the plan, so the review bars read "n/5". */
const TASKS_PER_DAY = 5;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
/** Weeks before the open one that closed without fault points (the clean-week streak). */
const CLEAN_WEEKS_BEFORE = 2;
const THURSDAY = 3;
/** Minutes the Thursday deep work block started late, past the late-start grace. */
const THURSDAY_LATE_MINUTES = 12;
/** Minutes after its start that the abandoned review task was begun on the open day. */
const REVIEW_LATE_MINUTES = 20;
const LATE_FAULT_POINTS = 1;
/** Pomodoros the canvas shows for today's deep work block ("1 / 3"). */
const DEEP_WORK_POMODOROS = 3;
/** The Thursday of the earlier weeks that the canvas month draws late, in days before the open week. */
const EARLIER_LATE_DAYS_BEFORE = 11;

const dayAfter = (isoDay: string, n: number) =>
  new Date(Date.parse(`${isoDay}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * Gives the demo user the sample data of the Schedule artboard: the timetable rows, the open
 * week with its plan tasks, work sessions, wake photos and one late-start fault, and two clean
 * weeks before it, and the earlier days of the month with their wake photos and finished blocks.
 * States follow the simulated clock, so at Saturday 09:35 the week reads as on
 * the canvas. Idempotent: a user that already has a week is left as it is.
 */
export function seedDemoSchedule(deps: DemoScheduleDeps): "seeded" | "exists" {
  const { store, stores, userId } = deps;
  const status = seedDemoWeek({
    store,
    userId,
    firstDay: deps.firstDay,
    newId: () => deps.weekId,
  });
  if (status === "exists") return "exists";
  for (let k = 1; k <= CLEAN_WEEKS_BEFORE; k++) {
    store.addWeek({
      id: `${deps.weekId}-before-${k}`,
      userId,
      firstDay: dayAfter(deps.firstDay, -k * WEEK_DAYS),
      state: "closed",
      closedAnnounced: true,
      reviewAnnounced: true,
    });
  }

  const names = NAMES[deps.locale];
  const zone = zoneSetting(SETTINGS["calendar.time_zone"].default);
  const at = (date: string, hhmm: string) => {
    const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
    return zonedInstant(y, mo, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)), zone);
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const nowMs = deps.now().getTime();
  const work = SETTINGS["schedule.pomodoro_work_minutes"].default;
  const rowOf = Object.fromEntries(ROWS.map((r) => [r.key, r])) as Record<RowKey, RowSpec>;

  // The demo sheet stands for an account that already has history: its rows count as created
  // long ago, so the earlier days of the canvas month still show them.
  const ctx = { today: "1970-01-01" };
  for (const r of ROWS) {
    const body = {
      start: r.start,
      end: r.end,
      name: names.rows[r.key],
      type: r.type,
      displayType: r.displayType,
      monitored: r.monitored,
      repeatDays: r.repeatDays,
    };
    stores.timetableRows.create(userId, body, ctx);
  }

  let seq = 0;
  const addTask = (
    date: string,
    title: string,
    state: TaskState,
    row?: RowSpec,
    minutes = 0,
  ): PlanTask => {
    const task: PlanTask = {
      id: `${deps.weekId}-task-${++seq}`,
      userId,
      title,
      day: date,
      window: row ? { start: row.start, end: row.end } : null,
      estimatedMinutes: row ? minutes : 30,
      energyLevel: null,
      definitionOfDone: null,
      monitoringProfile: row?.monitored ? "camera" : "none",
      kind: "desk",
      state,
      carriedCount: 0,
      priority: "normal",
      pendingAsk: null,
      parentRecurrenceId: null,
    };
    store.addTask(task);
    return task;
  };
  const addSession = (
    task: PlanTask,
    startMs: number,
    durationMinutes: number,
    endMs: number | null,
    place?: { index: number; count: number },
  ) => {
    const session: WorkSession = {
      id: `${task.id}-session`,
      userId,
      taskId: task.id,
      startedAt: iso(startMs),
      durationMinutes,
      endedAt: endMs === null ? null : iso(endMs),
      endAnnounced: endMs !== null,
      pomodoroBreak: { kind: "break", minutes: 0 },
      ...(place ? { pomodoroIndex: place.index, pomodoroCount: place.count } : {}),
    };
    stores.sessions.add(session);
  };
  const rowMinutes = (r: RowSpec) =>
    (at("2000-01-01", r.end) - at("2000-01-01", r.start)) / MINUTE_MS;
  const taskRowsOn = (weekday: Weekday) =>
    ROWS.filter((r) => r.type === "task" && r.repeatDays.includes(weekday));
  /** A wake photo sent and passed on time. */
  const addWake = (date: string, id: string) => {
    const wakeMs = at(date, rowOf.wake.start);
    stores.wake.put({
      challengeId: id,
      userId,
      wakeAt: iso(wakeMs),
      sentAt: iso(wakeMs),
      challengeKey: "routine.wake_challenge.fingers",
      windowEndsAt: iso(wakeMs + 10 * MINUTE_MS),
      state: "graded",
      receivedAt: iso(wakeMs),
      grade: "pass",
    });
    stores.wake.putDay(userId, date, id);
  };
  /** A finished task block; the deep work block also has its session, `late` minutes after start. */
  const addDoneBlock = (date: string, row: RowSpec, late: number) => {
    const minutes = rowMinutes(row);
    const task = addTask(date, names.rows[row.key], "done", row, minutes);
    if (row.key !== "deepWork") return null;
    const begin = at(date, row.start) + late * MINUTE_MS;
    addSession(task, begin, minutes, begin + minutes * MINUTE_MS);
    return begin;
  };

  for (let i = 0; i < WEEK_DAYS; i++) {
    const date = dayAfter(deps.firstDay, i);
    const weekday = ALL_DAYS[i]!;
    const startOfDay = at(date, "00:00");
    const past = at(dayAfter(date, 1), "00:00") <= nowMs;
    const today = startOfDay <= nowMs && !past;
    const rowTasks = taskRowsOn(weekday);
    let fillers = 0;

    // Wake photo, checked in on time on every day of the week that has begun.
    if (at(date, rowOf.wake.start) <= nowMs && rowOf.wake.repeatDays.includes(weekday)) {
      addWake(date, `${deps.weekId}-wake-${i}`);
    }

    for (const row of rowTasks) {
      const minutes = rowMinutes(row);
      const title = names.rows[row.key];
      const startMs = at(date, row.start);
      if (past) {
        const late = i === THURSDAY && row.key === "deepWork" ? THURSDAY_LATE_MINUTES : 0;
        const begin = addDoneBlock(date, row, late);
        if (begin !== null && late > 0) {
          stores.ledger.addFault({
            userId,
            faultId: `${deps.weekId}-fault-late-start`,
            type: "late_start",
            points: LATE_FAULT_POINTS,
            occurredAt: iso(begin),
            waived: false,
          });
        }
      } else if (today && row.key === "review" && at(date, row.end) <= nowMs) {
        // Begun late, then given up: the block reads missed with its lateness.
        const task = addTask(date, title, "skipped", row, minutes);
        const begin = startMs + REVIEW_LATE_MINUTES * MINUTE_MS;
        addSession(task, begin, minutes, begin);
      } else if (today && row.key === "deepWork" && startMs <= nowMs) {
        // The block is sized in whole pomodoros of the user's work length, so the focus bar
        // reads "1 / 3"; a running session lasts one pomodoro, never the whole block.
        const sized = DEEP_WORK_POMODOROS * work;
        if (deps.runningSession) {
          const task = addTask(date, title, "in_progress", row, sized);
          addSession(task, startMs, work, null, { index: 1, count: DEEP_WORK_POMODOROS });
        } else {
          addTask(date, title, "planned", row, sized);
        }
      } else {
        addTask(date, title, "planned", row, minutes);
      }
    }

    // Plan tasks without a block of their own fill the day up to the planned count.
    for (let n = rowTasks.length; n < TASKS_PER_DAY; n++) {
      const title = names.fillers[fillers++ % names.fillers.length]!;
      const skipped = past && i === THURSDAY && n === TASKS_PER_DAY - 1;
      const state: TaskState = skipped ? "skipped" : past || today ? "done" : "planned";
      addTask(date, title, state);
    }
  }

  // Earlier days of the month, so the month view has a history. No fault is recorded for the
  // late one: the weeks before the open one count as clean.
  const lateDate = dayAfter(deps.firstDay, -EARLIER_LATE_DAYS_BEFORE);
  const monthStart = `${deps.now().toISOString().slice(0, 7)}-01`;
  for (let date = monthStart; date < deps.firstDay; date = dayAfter(date, 1)) {
    const weekday = ALL_DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
    addWake(date, `${deps.weekId}-wake-${date}`);
    for (const row of taskRowsOn(weekday)) {
      const late = date === lateDate && row.key === "deepWork" ? THURSDAY_LATE_MINUTES : 0;
      addDoneBlock(date, row, late);
    }
  }
  return "seeded";
}
