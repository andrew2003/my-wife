import type { ReviewNote } from "@my-wife/contracts";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

export interface ReviewNoteInput {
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
  return { wentWell, watchOut };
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
