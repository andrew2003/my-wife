import type { ReviewNote } from "@my-wife/contracts";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

const WEEKDAY_NAMES = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
/** Notes shown per list; the canvas has room for two. */
export const REVIEW_NOTES_PER_LIST = 2;
/** A repeating block needs at least this many kept days to be called a streak. */
const MIN_BLOCK_STREAK_DAYS = 2;

/** A wake check-in that was due on a day of the week so far. */
export interface WakeDayFact {
  day: string;
  /** Photo accepted and sent within the wake grace. */
  onTime: boolean;
}
/** One occurrence of a task block that has begun (day so far; today only once its start passed). */
export interface BlockFact {
  title: string;
  day: string;
  done: boolean;
  /** Minutes between the block start and the first session start; 0 when it never started. */
  lateMinutes: number;
}
export interface TimelineFacts {
  /** Local date of "now", `YYYY-MM-DD`. */
  today: string;
  /** A block is late only beyond this many minutes (`monitor.late_start_grace_minutes`). */
  lateGraceMinutes: number;
  wakeDays: WakeDayFact[];
  blocks: BlockFact[];
}

export interface ReviewNoteInput {
  /** Facts of the days so far; without them the timeline notes are skipped. */
  timeline?: TimelineFacts;
  /** The week is still running: unfinished tasks are not yet a problem. */
  open: boolean;
  planned: number;
  completed: number;
  openTasks: number;
  carried: number;
  lateCount: number;
  faultPoints: number;
  scaleMax: number;
  cleanWeekStreak: number;
  overspentExcessVnd: number;
  overranCount: number;
}

const well = (k: string, params: ReviewNote["params"] = {}): ReviewNote => ({
  messageKey: `schedule.review.well.${k}`,
  params,
});
const watch = (k: string, params: ReviewNote["params"] = {}): ReviewNote => ({
  messageKey: `schedule.review.watch.${k}`,
  params,
});

/**
 * Chooses the "went well" and "watch out" sentences. Code picks keys and parameters from hard
 * numbers only; the text lives in the locale files and no AI label is involved.
 */
export function chooseReviewNotes(i: ReviewNoteInput): {
  wentWell: ReviewNote[];
  watchOut: ReviewNote[];
} {
  const wentWell: ReviewNote[] = [];
  const watchOut: ReviewNote[] = [];
  if (i.timeline) {
    const t = i.timeline;
    // Wake on time: only when every check-in due so far was on time.
    const onTime = t.wakeDays.filter((w) => w.onTime).length;
    if (t.wakeDays.length > 0 && onTime === t.wakeDays.length) {
      wentWell.push(well("wake_on_time", { days: onTime, of: t.wakeDays.length }));
    }
    // Block streak: the repeating block kept on the most days; ties go to the higher share,
    // then to the block seen first.
    const byTitle = new Map<string, { days: number; of: number }>();
    for (const b of t.blocks) {
      const e = byTitle.get(b.title) ?? { days: 0, of: 0 };
      e.of++;
      if (b.done) e.days++;
      byTitle.set(b.title, e);
    }
    let best: { block: string; days: number; of: number } | undefined;
    for (const [block, e] of byTitle) {
      if (e.days < MIN_BLOCK_STREAK_DAYS) continue;
      if (
        !best ||
        e.days > best.days ||
        (e.days === best.days && e.days * best.of > best.days * e.of)
      )
        best = { block, ...e };
    }
    if (best) wentWell.push(well("block_streak", best));
    // Late start: the latest earlier day with a late block (longest first), then the longest late
    // block today.
    const late = t.blocks.filter((b) => b.lateMinutes > t.lateGraceMinutes);
    const earlier = late
      .filter((b) => b.day < t.today)
      .sort((a, b) =>
        a.day === b.day ? b.lateMinutes - a.lateMinutes : a.day < b.day ? 1 : -1,
      )[0];
    if (earlier) {
      const weekday = WEEKDAY_NAMES[new Date(`${earlier.day}T00:00:00Z`).getUTCDay()]!;
      watchOut.push(watch("late_start", { weekday, block: earlier.title }));
    }
    const today = late
      .filter((b) => b.day === t.today)
      .sort((a, b) => b.lateMinutes - a.lateMinutes)[0];
    if (today)
      watchOut.push(watch("late_today", { block: today.title, minutes: today.lateMinutes }));
  }
  if (!i.open && i.planned > 0 && i.completed === i.planned) {
    wentWell.push(well("all_done", { completed: i.completed, planned: i.planned }));
  }
  if (i.faultPoints === 0) wentWell.push(well("no_faults"));
  if (i.cleanWeekStreak > 1) wentWell.push(well("clean_streak", { weeks: i.cleanWeekStreak }));

  if (!i.open && i.openTasks + i.carried > 0) {
    watchOut.push(watch("tasks_unfinished", { count: i.openTasks + i.carried }));
  }
  if (i.lateCount > 0) watchOut.push(watch("late", { count: i.lateCount }));
  if (i.faultPoints > 0) {
    const key = i.faultPoints >= i.scaleMax ? "faults_at_max" : "faults";
    watchOut.push(watch(key, { points: i.faultPoints, max: i.scaleMax }));
  }
  if (i.overspentExcessVnd > 0)
    watchOut.push(watch("overspent", { excessVnd: i.overspentExcessVnd }));
  if (i.overranCount > 0) watchOut.push(watch("estimates_overran", { count: i.overranCount }));
  return {
    wentWell: wentWell.slice(0, REVIEW_NOTES_PER_LIST),
    watchOut: watchOut.slice(0, REVIEW_NOTES_PER_LIST),
  };
}

export interface StreakWeek {
  firstDay: string;
  /** The week is over (its closing event was announced). */
  closed: boolean;
  /** Fault points that still count (not waived). */
  points: number;
}

const shiftWeek = (firstDay: string, weeks: number) =>
  new Date(Date.parse(`${firstDay}T00:00:00Z`) + weeks * WEEK_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);

/**
 * Consecutive finished weeks without fault points. Starts at the reviewed week when it is over,
 * otherwise at the week before it; stops at the first gap, open week or week with points.
 */
export function countCleanWeekStreak(
  reviewedFirstDay: string,
  reviewedClosed: boolean,
  weeks: StreakWeek[],
): number {
  const byDay = new Map(weeks.map((w) => [w.firstDay, w]));
  let streak = 0;
  for (let k = reviewedClosed ? 0 : 1; ; k++) {
    const w = byDay.get(shiftWeek(reviewedFirstDay, -k));
    if (!w || !w.closed || w.points > 0) return streak;
    streak++;
  }
}
