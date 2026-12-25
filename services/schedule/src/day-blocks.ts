import { overlapsOutage, type Outage } from "./outages";
import { SETTINGS } from "@my-wife/contracts";
import { customOccurrence } from "./custom-checkin";
import type { LeaveRecord } from "./leave";
import type { PlanTask } from "./plan";
import { zonedInstant, zoneSetting } from "./review";
import type { RoutineDef } from "./routine-defs";
import {
  effectiveLevel,
  buildStarterRoutines,
  type RoutineLevel,
  type RoutineStore,
} from "./routines";
import { planRoutineBlocks, wakeTimeOf } from "./routine-blocks";
import { resolveCommitSettings } from "./routine-commit";
import { pomodoroCount, resolvePomodoroSettings } from "./pomodoro";
import { completedNaturally, type WorkSession } from "./sessions";
import { isPastGrace } from "./checkin-lateness";
import { wakeAskOutcome, wakeChallengeOutcome } from "./routine-week";
import { isWakeNeutral, photoChallengeOf } from "./wake";
import type { WakeStore } from "./wake";
import type { TimetableRow } from "./timetable-rows";

const MINUTE_MS = 60_000;

export type BlockState =
  | "done"
  | "missed"
  | "in_progress"
  | "upcoming"
  | "finished_early"
  | "leave_requested"
  | "leave_granted";
export type BlockCheckinKind = "wake_photo" | "button" | "reminder_only" | "none";

export interface StateInput {
  nowMs: number;
  startMs: number;
  endMs: number;
  /** The plan task of the block, summarised; null when the block has none. */
  task: { state: PlanTask["state"]; startedAtMs: number | null; finishedEarly: boolean } | null;
  /** A leave was granted for this occurrence. */
  leave: boolean;
}

const lateMinutes = (fromMs: number, startMs: number): number =>
  Math.max(0, Math.floor((fromMs - startMs) / MINUTE_MS));

/**
 * Pure: the state of a task block and how late it started. A granted leave wins over the
 * clock. The clock decides only where the plan is silent: a planned task inside its window
 * counts as running (with no lateness until it starts), and one left unstarted past the end is missed.
 */
export function deriveBlockState(i: StateInput): { state: BlockState; minutesLate: number | null } {
  if (i.leave) return { state: "leave_granted", minutesLate: null };
  const t = i.task;
  if (t?.state === "done") {
    return {
      state: t.finishedEarly ? "finished_early" : "done",
      minutesLate: t.startedAtMs === null ? null : lateMinutes(t.startedAtMs, i.startMs),
    };
  }
  if (t?.state === "in_progress") {
    return {
      state: "in_progress",
      minutesLate: t.startedAtMs === null ? null : lateMinutes(t.startedAtMs, i.startMs),
    };
  }
  // A task given up after it started keeps how late it started; one never started has none.
  if (t && t.state !== "planned") {
    return {
      state: "missed",
      minutesLate: t.startedAtMs === null ? null : lateMinutes(t.startedAtMs, i.startMs),
    };
  }
  if (i.nowMs < i.startMs) return { state: "upcoming", minutesLate: null };
  // Current by the clock with no recorded start: lateness is the gap to a real start, and
  // there is none yet, so it is unknown rather than counted from the clock.
  if (i.nowMs < i.endMs) return { state: "in_progress", minutesLate: null };
  return { state: "missed", minutesLate: null };
}

export interface DayBlocksDeps {
  tasksOn(userId: string, day: string): PlanTask[];
  sessionsOf(userId: string, taskId: string): WorkSession[];
  /** Longest work session; the pomodoro count uses the length a session really gets. */
  sessionMaxMinutes?: number;
  leaves(userId: string): LeaveRecord[];
  routineStore: RoutineStore;
  wakeStore: WakeStore;
  /** The routines the user added. */
  customRoutines?(userId: string): RoutineDef[];
  /** A routine block that overlaps one is never missed or late. */
  outages?: readonly Outage[];
}

const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

interface RoutineMatch {
  routineId: string;
  level: RoutineLevel;
  checkinKind: BlockCheckinKind;
  /** Minutes after local midnight; the reminder of a bedtime can fall on the day before. */
  reminderMinutes: number | null;
  /** Local `HH:MM` the check-in is due, before the grace. */
  due: string;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The routines the user added that a block can stand for, by what was in force on `date`. They
 * have no window, only a time, which has to fall inside the block.
 */
function customCandidates(
  row: TimetableRow,
  raw: Record<string, unknown>,
  date: string,
  deps: DayBlocksDeps,
  userId: string,
  at: Date,
) {
  return (deps.customRoutines?.(userId) ?? []).flatMap((stored) => {
    const occurrence = customOccurrence(stored, raw, date);
    if (!occurrence) return [];
    const { time, name, leadMinutes } = occurrence.def;
    const minutes = toMinutes(time);
    if (minutes < toMinutes(row.start) || minutes >= toMinutes(row.end)) return [];
    const level = effectiveLevel(deps.routineStore, userId, stored, at);
    if (level === "off") return [];
    const match: RoutineMatch = {
      routineId: stored.id,
      level,
      checkinKind: level === "remind" ? "reminder_only" : "button",
      reminderMinutes: minutes - leadMinutes,
      due: time,
    };
    return [{ match, named: sameName(name ?? "", row.name), atStart: time === row.start }];
  });
}

/**
 * Which routine a routine block stands for, by the times the routine is planned at. Wake and
 * bedtime come first; then a user routine the block is named after, or one starting with a block
 * no meal window starts with; then a meal; then a user routine whose time falls in the block.
 */
function matchRoutine(
  row: TimetableRow,
  raw: Record<string, unknown>,
  date: string,
  deps: DayBlocksDeps,
  userId: string,
  at: Date,
): RoutineMatch | null {
  const store = deps.routineStore;
  const plan = planRoutineBlocks(raw, date, []);
  // A routine at `off` is not in the schedule (spec 22 section 1), so no block stands for it.
  const rs = buildStarterRoutines(raw).filter(
    (r) => effectiveLevel(store, userId, r, at) !== "off",
  );
  const start = toMinutes(row.start);
  const end = toMinutes(row.end);
  const isMeal = (r: (typeof rs)[number]) => r.kind !== "wake" && r.kind !== "sleep";
  const fixed = rs.find((r) => {
    if (r.kind === "wake") return row.start === wakeTimeOf(raw, date);
    if (r.kind === "sleep") {
      const b = plan.blocks.find((x) => x.id === r.id);
      return !!b?.start && row.start === b.start;
    }
    return false;
  });
  const own = fixed ? [] : customCandidates(row, raw, date, deps, userId, at);
  const mealStarts = rs.some((r) => isMeal(r) && r.window?.from === row.start);
  const named = own.find((c) => c.named) ?? (mealStarts ? undefined : own.find((c) => c.atStart));
  if (named) return named.match;
  // A meal block is the row that overlaps the meal window.
  const found =
    fixed ??
    rs.find(
      (r) =>
        isMeal(r) && !!r.window && start < toMinutes(r.window.to) && toMinutes(r.window.from) < end,
    );
  if (!found) return own[0]?.match ?? null;
  const level = effectiveLevel(store, userId, found, at);
  const placed = plan.blocks.find((x) => x.id === found.id);
  let reminderMinutes: number | null = null;
  if (found.kind === "wake") reminderMinutes = toMinutes(wakeTimeOf(raw, date));
  else if (found.kind === "meal" && found.window) reminderMinutes = toMinutes(found.window.from);
  else if (found.kind === "sleep" && placed?.start) {
    const lead = raw["routine.bedtime_lead_minutes"];
    const leadMin =
      typeof lead === "number" && Number.isInteger(lead) && lead >= 0
        ? lead
        : (SETTINGS["routine.bedtime_lead_minutes"].default as number);
    reminderMinutes = toMinutes(placed.start) - leadMin;
  }
  const checkinKind: BlockCheckinKind =
    level === "remind"
      ? "reminder_only"
      : found.kind === "wake"
        ? "wake_photo"
        : found.kind === "sleep"
          ? "none"
          : "button";
  return {
    routineId: found.id,
    level,
    checkinKind,
    reminderMinutes,
    due: found.kind === "wake" ? wakeTimeOf(raw, date) : (found.window?.to ?? row.end),
  };
}

export interface DayBlockOccurrence {
  id: string | null;
  state: BlockState;
  startsAt: string;
  endsAt: string;
  minutesLate: number | null;
  routine: { routineId: string; checkinKind: BlockCheckinKind; reminderAt: string | null } | null;
  /** Pomodoro the block is at and how many it holds; null with no plan task (ADR 0094). */
  pomodoroIndex: number | null;
  pomodoroCount: number | null;
}

/**
 * Adds the occurrence (ids, state, lateness, routine facts) to each block of one local day. A
 * routine block that asks for a check-in also gets `late`, judged with the routine's grace.
 */
export function buildDayBlocks(
  deps: DayBlocksDeps,
  userId: string,
  date: string,
  rows: TimetableRow[],
  raw: Record<string, unknown>,
  now: Date,
): Array<TimetableRow & { occurrence: DayBlockOccurrence; late?: boolean }> {
  const zone = zoneSetting(raw["calendar.time_zone"]);
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const at = (hhmm: string) =>
    zonedInstant(y, mo, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)), zone);
  const tasks = deps.tasksOn(userId, date);
  const leaves = deps.leaves(userId);
  const taken = new Set<string>();
  const nowMs = now.getTime();

  return rows.map((row) => {
    const startMs = at(row.start);
    const endMs = at(row.end);
    const base = {
      startsAt: new Date(startMs).toISOString(),
      endsAt: new Date(endMs).toISOString(),
    };
    const routine =
      row.type === "routine_block" ? matchRoutine(row, raw, date, deps, userId, now) : null;

    if (routine) {
      const occurrenceId = `${routine.routineId}:${date}`;
      let checkinMs: number | null = null;
      const isWake = routine.checkinKind === "wake_photo";
      const challenge =
        routine.checkinKind === "wake_photo"
          ? photoChallengeOf(deps.wakeStore, userId, date)
          : undefined;
      // A wake-up without a photo challenge is answered by the I-am-up button.
      const ask =
        routine.checkinKind === "wake_photo" && !challenge
          ? deps.routineStore.getWakeAsk(userId, date)
          : undefined;
      if (
        routine.checkinKind === "wake_photo" &&
        !challenge &&
        (ask ||
          routine.level === "track" ||
          resolveCommitSettings(raw, routine.routineId).method === "button")
      ) {
        routine.checkinKind = "button";
      }
      // A meal that was asked about is judged by what the question said (#1747).
      const asked =
        routine.checkinKind === "button" && !ask
          ? deps.routineStore.getAsked(userId, routine.routineId, date)
          : undefined;
      const dueMs = asked?.dueMs ?? at(routine.due);
      const graceOf = () =>
        challenge?.graceMinutes ??
        ask?.graceMinutes ??
        asked?.graceMinutes ??
        resolveCommitSettings(raw, routine.routineId).graceMinutes;
      const neutral = challenge
        ? isWakeNeutral(challenge)
        : (!!ask?.excused || asked?.reachable === false) &&
          !deps.routineStore.getCheckin(userId, routine.routineId, date);
      if (routine.checkinKind === "wake_photo") {
        const rec = challenge?.receivedAt;
        checkinMs = rec ? Date.parse(rec) : null;
      } else if (routine.checkinKind === "button") {
        const rec = deps.routineStore.getCheckin(userId, routine.routineId, date);
        checkinMs = rec ? Date.parse(rec) : null;
      }
      const confirms = routine.checkinKind === "wake_photo" || routine.checkinKind === "button";
      // A wake-up nothing was sent for asked nothing, as the routine week reads it.
      const unasked = isWake && !challenge && !ask;
      let state: BlockState;
      let minutesLate: number | null = null;
      if (checkinMs !== null) {
        state = "done";
        minutesLate = lateMinutes(checkinMs, startMs);
      } else if (nowMs < startMs) state = "upcoming";
      else if (nowMs < endMs) {
        state = "in_progress";
        minutesLate = confirms ? lateMinutes(nowMs, startMs) : null;
      } else state = confirms ? "missed" : "done";
      // No check-in was asked before the routine was tracked. A sent wake challenge is a
      // recorded fact, which the seeding instant of a starter does not hide.
      if (state === "missed") {
        // A sent challenge or button keeps the grace it was sent with.
        const deadlineMs = dueMs + graceOf() * MINUTE_MS;
        const after = (key: string) => {
          const since = raw[`routine.${key}.${routine.routineId}`];
          return typeof since === "string" && Date.parse(since) > deadlineMs;
        };
        if (unasked || neutral || after("tracked_since") || (!challenge && after("seeded_at")))
          state = "done";
      }
      // Whether the check-in was late: the same rules as the routine week marks.
      let late: boolean | undefined;
      if (confirms) {
        const { graceMinutes } = resolveCommitSettings(raw, routine.routineId);
        if (
          unasked ||
          neutral ||
          state === "upcoming" ||
          (state === "done" && checkinMs === null)
        ) {
          late = false;
        } else if (challenge) {
          late =
            wakeChallengeOutcome(challenge, challenge.graceMinutes ?? graceMinutes, nowMs) ===
            "late";
        } else if (ask) {
          const rec = deps.routineStore.getCheckin(userId, routine.routineId, date);
          late = wakeAskOutcome(ask, rec, nowMs) === "late";
        } else {
          late = isPastGrace(dueMs, checkinMs ?? nowMs, asked?.graceMinutes ?? graceMinutes);
        }
      }
      let waived = false;
      if (confirms && (late || state === "missed")) {
        waived = overlapsOutage(deps.outages, startMs, dueMs + graceOf() * MINUTE_MS);
        if (waived) {
          late = false;
          if (state === "missed") state = "done";
        }
      }
      if (unasked || neutral || waived) minutesLate = null;
      else if ((challenge?.excused || ask?.excused) && checkinMs !== null) minutesLate = 0;
      return {
        ...row,
        ...(late === undefined ? {} : { late }),
        occurrence: {
          id: occurrenceId,
          state,
          ...base,
          minutesLate,
          pomodoroIndex: null,
          pomodoroCount: null,
          routine: {
            routineId: routine.routineId,
            checkinKind: routine.checkinKind,
            reminderAt:
              routine.reminderMinutes === null
                ? null
                : new Date(
                    startMs - (toMinutes(row.start) - routine.reminderMinutes) * MINUTE_MS,
                  ).toISOString(),
          },
        },
      };
    }

    // A task block: the plan task on that day with the same window (same title preferred).
    const matches = tasks.filter(
      (t) => !taken.has(t.id) && t.window?.start === row.start && t.window.end === row.end,
    );
    const task = matches.find((t) => t.title === row.name) ?? matches[0];
    if (task) taken.add(task.id);
    const sessions = task ? deps.sessionsOf(userId, task.id) : [];
    const first = sessions.map((s) => Date.parse(s.startedAt)).sort((a, b) => a - b)[0] ?? null;
    // Judge the latest-ended session: an earlier early stop does not count once a later one ran out.
    const latest = sessions
      .filter((x) => x.endedAt !== null)
      .sort((x, y) => Date.parse(y.endedAt as string) - Date.parse(x.endedAt as string))[0];
    // A late completion reads as done, whatever happened to the session given up before it.
    // Nor does a session that a forced carry cut short.
    const finishedEarly =
      !task?.completedLate && !!latest && !latest.endedByCarryOver && !completedNaturally(latest);
    const { state, minutesLate } = deriveBlockState({
      nowMs,
      startMs,
      endMs,
      task: task ? { state: task.state, startedAtMs: first, finishedEarly } : null,
      leave: !!task && leaves.some((l) => l.taskId === task.id),
    });
    // The next pomodoro is the one after the completed ones; the count never falls below it.
    const index = task ? sessions.filter(completedNaturally).length + 1 : null;
    const count =
      task && index !== null
        ? Math.max(
            index,
            pomodoroCount(
              task.estimatedMinutes,
              resolvePomodoroSettings(raw, deps.sessionMaxMinutes).workMinutes,
            ),
          )
        : null;
    return {
      ...row,
      occurrence: {
        id: task?.id ?? null,
        state,
        ...base,
        minutesLate,
        routine: null,
        pomodoroIndex: index,
        pomodoroCount: count,
      },
    };
  });
}
